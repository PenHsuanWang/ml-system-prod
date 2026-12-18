"""Provider-aware IAM regression tests for the MinIO runtime verifier."""

from types import SimpleNamespace
from urllib.parse import quote_plus

import pytest

from scripts.qualify_provider_compose_runtime import _verify_minio_reader


@pytest.mark.parametrize(
    "fault",
    [
        None,
        "head_object",
        "get_object",
        "list_object_versions",
        "sibling",
        "missing",
        "transport",
        "wrong_code",
        "http_404",
    ],
)
def test_minio_reader_rejects_false_denials_and_unexpected_access(fault):
    from botocore.exceptions import ClientError, EndpointConnectionError

    key = "equipment/trace file.parquet"
    closed = []
    calls = []

    def positive(bucket, prefix, **unused):
        if prefix == "equipment/":
            return {
                "EncodingType": "url",
                "IsTruncated": False,
                "Contents": [] if fault == "missing" else [{"Key": quote_plus(key, safe="/")}],
            }
        return denied("sibling")

    def denied(operation, **params):
        calls.append(operation)
        if fault == operation:
            return {"Body": SimpleNamespace(close=lambda: closed.append(True))}
        if operation == "get_object":
            assert params["Key"] == key
            if fault == "transport":
                raise EndpointConnectionError(endpoint_url="https://fixture.invalid")
        code = "InvalidAccessKeyId" if fault == "wrong_code" else "AccessDenied"
        status = 404 if fault == "http_404" else 403
        raise ClientError(
            {"Error": {"Code": code}, "ResponseMetadata": {"HTTPStatusCode": status}}, operation
        )

    reader = SimpleNamespace(
        list_objects_v2=lambda Bucket, Prefix, **kw: positive(Bucket, Prefix, **kw),
        **{
            op: (lambda op=op, **params: denied(op, **params))
            for op in ("head_object", "get_object", "list_object_versions")
        },
    )
    if fault:
        with pytest.raises(EndpointConnectionError if fault == "transport" else AssertionError):
            _verify_minio_reader(reader, [key])
        if fault == "get_object":
            assert closed == [True]
        if fault == "missing":
            assert not calls
    else:
        assert len(_verify_minio_reader(reader, [key])["denials"]) == 5
