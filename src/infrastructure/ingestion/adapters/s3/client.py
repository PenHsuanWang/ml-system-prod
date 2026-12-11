"""Explicitly configured SDK requests for one approved S3 object."""

from __future__ import annotations

import os
import re
import stat
import time
from collections.abc import Iterator
from contextlib import ExitStack, contextmanager, suppress
from pathlib import Path
from typing import Any
from urllib.parse import parse_qsl, quote, urlsplit

from src.domain.ingestion.errors import (
    AcquisitionDeadline,
    AcquisitionFailed,
    ExtractionByteLimitExceeded,
    SnapshotInvalid,
    SourceChanged,
    SourceRejected,
)
from src.domain.ingestion.models import ExtractionLimits
from src.infrastructure.ingestion.adapters.s3.contract import ConnectionConfig, Template
from src.infrastructure.ingestion.storage.raw_snapshot_writer import (
    _file_identity,
    relative_file_fd,
)

_TEMPORARY = {
    "InternalError",
    "RequestTimeout",
    "RequestTimeoutException",
    "ServiceUnavailable",
    "SlowDown",
    "Throttling",
    "ThrottlingException",
    "TooManyRequestsException",
}
_ETAG = re.compile(r'"[!#-~]{1,1022}"')


def remaining(deadline: float) -> float:
    seconds = deadline - time.monotonic()
    if seconds <= 0:
        raise AcquisitionDeadline("S3 acquisition reached its deadline")
    return seconds


def chunk_size(limits: ExtractionLimits) -> int:
    return min(65536, limits.max_bytes, limits.max_line_bytes)


def _secret(path: Path) -> str:
    try:
        with relative_file_fd(path.parent, path.name) as fd:
            info = os.fstat(fd)
            if (
                info.st_uid != os.geteuid()
                or stat.S_IMODE(info.st_mode) & 0o077
                or info.st_nlink != 1
                or not 0 < info.st_size <= 16384
            ):
                raise ValueError
            with os.fdopen(os.dup(fd), "rb") as stream:
                raw = stream.read(16385)
            if len(raw) != info.st_size or _file_identity(info) != _file_identity(os.fstat(fd)):
                raise ValueError
            value = raw.decode("ascii").removesuffix("\n").removesuffix("\r")
            if not value or any(not 33 <= ord(char) <= 126 for char in value):
                raise ValueError
            return value
    except (OSError, ValueError, SnapshotInvalid):
        raise SourceRejected("Approved S3 credential file is invalid or inaccessible") from None


def _check_target(request: Any, connection: ConnectionConfig, template: Template) -> None:
    origin = urlsplit(connection.endpoint_url)
    target = urlsplit(request.url)
    key_path = "/" + quote(template.key, safe="/")
    authority = origin.netloc
    if connection.addressing_style == "virtual":
        authority = f"{template.bucket}.{authority}"
    else:
        key_path = f"/{template.bucket}{key_path}"

    try:
        query = parse_qsl(target.query, strict_parsing=True)
    except ValueError:
        raise SourceRejected("SDK request would leave the approved S3 object boundary") from None
    version_query = [("versionId", template.version_id)] if template.version_id is not None else []
    if (
        request.method not in ("HEAD", "GET")
        or target.scheme != "https"
        or target.netloc != authority
        or target.path != key_path
        or target.fragment
        or query != version_query
    ):
        raise SourceRejected("SDK request would leave the approved S3 object boundary")


def _reject_response(status: int, code: str | None, deleted: bool, template: Template) -> None:
    if status == 412 or (
        template.version_id is not None and (code in ("NoSuchVersion", "DeleteMarker") or deleted)
    ):
        raise SourceChanged("Approved S3 object revision is unavailable or changed")
    if status in (408, 429, 500, 502, 503, 504) or code in _TEMPORARY:
        raise AcquisitionFailed("S3 service is temporarily unavailable")
    raise SourceRejected("S3 service rejected the approved object request")


@contextmanager
def _sdk_client(connection: ConnectionConfig, template: Template, deadline: float) -> Iterator[Any]:
    try:
        from boto3.session import Session  # type: ignore[import-not-found,import-untyped,unused-ignore]
        from botocore.config import Config  # type: ignore[import-not-found,import-untyped,unused-ignore]
        from botocore.parsers import (  # type: ignore[import-not-found,import-untyped,unused-ignore]
            ResponseParserError,
            create_parser,
        )
        from botocore.session import Session as CoreSession  # type: ignore[import-not-found,import-untyped,unused-ignore]
    except ImportError:
        raise SourceRejected("Optional S3 SDK is unavailable") from None

    access_id = _secret(connection.access_key_id_file)
    secret = _secret(connection.secret_access_key_file)
    token = _secret(connection.session_token_file) if connection.session_token_file else None
    with ExitStack() as files:
        verify: bool | str = True
        if connection.ca_file is not None:
            path = connection.ca_file
            try:
                fd = files.enter_context(relative_file_fd(path.parent, path.name))
                if not 0 < os.fstat(fd).st_size <= 1024 * 1024:
                    raise ValueError
                verify = f"/proc/self/fd/{fd}"
            except (ValueError, OSError, SnapshotInvalid):
                raise SourceRejected("Approved S3 CA bundle is invalid or inaccessible") from None
        seconds = remaining(deadline)
        core = CoreSession()
        core.set_config_variable("config_file", os.devnull)
        core.set_config_variable("credentials_file", os.devnull)
        session = Session(
            botocore_session=core,
            aws_access_key_id=access_id,
            aws_secret_access_key=secret,
            aws_session_token=token,
            region_name=connection.region,
        )
        client = session.client(
            "s3",
            endpoint_url=connection.endpoint_url,
            verify=verify,
            config=Config(
                signature_version="s3v4",
                ignore_configured_endpoint_urls=True,
                connect_timeout=min(connection.connect_timeout, seconds),
                read_timeout=min(connection.read_timeout, seconds),
                proxies={},
                retries={"total_max_attempts": 1, "mode": "standard"},
                s3={
                    "addressing_style": connection.addressing_style,
                    "use_accelerate_endpoint": False,
                },
                request_checksum_calculation="when_required",
                response_checksum_validation="when_required",
            ),
        )
        try:
            # The pinned SDK buffers non-success bodies before invoking its
            # retry hooks. Intercept the signed send before parsing to bound
            # that data and prevent region redirects or auxiliary requests.
            transport = client._endpoint.http_session

            def send_approved(request: Any, **_: Any) -> Any:
                remaining(deadline)
                _check_target(request, connection, template)
                response = transport.send(request)
                if response.status_code == 200:
                    return response
                try:
                    code = response.headers.get("x-amz-error-code")
                    if (
                        code is None
                        and request.method == "GET"
                        and response.status_code in (400, 404)
                    ):
                        # Inspect only a small error document for version and
                        # throttling codes. Never decode compressed error data.
                        payload = response.raw.read(16_385, decode_content=False)
                        if 0 < len(payload) <= 16_384:
                            with suppress(ResponseParserError):
                                parsed = create_parser("rest-xml").parse(
                                    {
                                        "body": payload,
                                        "headers": response.headers,
                                        "status_code": response.status_code,
                                    },
                                    None,
                                )
                                code = parsed.get("Error", {}).get("Code")
                    remaining(deadline)
                    _reject_response(
                        response.status_code,
                        code,
                        response.headers.get("x-amz-delete-marker") == "true",
                        template,
                    )
                finally:
                    with suppress(Exception):
                        response.raw.close()

            client.meta.events.register_first("before-send.s3", send_approved)
            yield client
        except BaseException:
            with suppress(Exception):
                client.close()
            raise
        else:
            client.close()


def _metadata(result: dict[str, Any], template: Template, limits: ExtractionLimits) -> int:
    if result.get("DeleteMarker") or (
        template.version_id is not None and result.get("VersionId") != template.version_id
    ):
        raise SourceChanged("S3 response did not identify the approved object version")
    if result.get("ContentRange") or result.get("ContentEncoding") not in (None, "identity"):
        raise SourceRejected("S3 response is partial or uses unsupported encoding")
    length = result.get("ContentLength")
    if type(length) is not int or length < 0:
        raise AcquisitionFailed("S3 response is missing a valid object length")
    if length > limits.max_bytes:
        raise ExtractionByteLimitExceeded("S3 object exceeds its approved byte limit")
    return length


def _read_object(
    client: Any, template: Template, limits: ExtractionLimits, deadline: float
) -> Iterator[bytes]:
    parameters = {"Bucket": template.bucket, "Key": template.key}
    if template.version_id is not None:
        parameters["VersionId"] = template.version_id
    remaining(deadline)
    head = client.head_object(**parameters)
    remaining(deadline)
    expected = _metadata(head, template, limits)
    if expected == 0:
        raise SnapshotInvalid("S3 object has no JSONL records")
    if template.revision_mode == "content":
        tag = head.get("ETag")
        if not isinstance(tag, str) or not _ETAG.fullmatch(tag):
            raise SourceRejected("S3 response has no usable conditional object validator")
        parameters["IfMatch"] = tag
    result = client.get_object(**parameters)
    body = result.get("Body")
    if body is None:
        raise AcquisitionFailed("S3 response did not contain an object stream")
    try:
        remaining(deadline)
        if _metadata(result, template, limits) != expected or (
            "IfMatch" in parameters and result.get("ETag") != parameters["IfMatch"]
        ):
            raise SourceChanged("S3 object metadata changed during acquisition")
        received = 0
        while True:
            remaining(deadline)
            chunk = body.read(chunk_size(limits))
            remaining(deadline)
            if not chunk:
                break
            received += len(chunk)
            if received > limits.max_bytes:
                raise ExtractionByteLimitExceeded("S3 object exceeds its approved byte limit")
            if received > expected:
                raise SourceChanged("S3 object exceeded its reported length")
            yield chunk
        if received != expected:
            raise AcquisitionFailed("S3 object stream ended before its reported length")
    except BaseException:
        with suppress(Exception):
            body.close()
        raise
    else:
        body.close()


def sdk_chunks(
    connection: ConnectionConfig, template: Template, limits: ExtractionLimits, deadline: float
) -> Iterator[bytes]:
    with _sdk_client(connection, template, deadline) as client:
        try:
            from botocore.exceptions import (  # type: ignore[import-not-found,import-untyped,unused-ignore]
                IncompleteReadError,
                SSLError,
            )

            yield from _read_object(client, template, limits, deadline)
        except SSLError:
            raise SourceRejected("S3 TLS verification failed") from None
        except IncompleteReadError:
            raise AcquisitionFailed("S3 object stream ended before its reported length") from None
