"""Run synthetic storage contracts on a new PVC using distinct writer/recovery/reader Pods."""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import time
from copy import deepcopy
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[1]
NAMESPACE = "ml-k8s-storage-contracts"


def command(arguments: list[str], **kwargs):
    return subprocess.run(
        arguments, check=True, timeout=90, capture_output=True, text=True, **kwargs
    )


def record(path: Path, value: str) -> None:
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(descriptor, "w") as stream:
        stream.write(value)


def lock_image(tag: str, output: Path) -> None:
    if not re.fullmatch(r"[a-z0-9][a-z0-9_.-]*:[A-Za-z0-9_.-]+", tag):
        raise ValueError("Use a local, explicitly tagged image without shell metacharacters")
    source = "docker.io/library/" + tag
    prefix = ["minikube", "-p", "minikube", "ssh", "--", "sudo", "ctr", "-n", "k8s.io", "images"]
    rows = [line.split() for line in command([*prefix, "list"]).stdout.splitlines()[1:]]
    matches = [parts[2] for parts in rows if len(parts) >= 3 and parts[0] == source]
    if len(matches) != 1 or not re.fullmatch(r"sha256:[a-f0-9]{64}", matches[0]):
        raise ValueError("Load the qualification image into the minikube profile first")
    reference = source.rsplit(":", 1)[0] + "@" + matches[0]
    if not any(parts[0] == reference for parts in rows):
        command([*prefix, "tag", source, reference])
    output.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    record(output, reference + "\n")
    print("Qualification manifest digest recorded")


def declarations(image: str, storage_class=None, access_mode="ReadWriteOnce", reader_node=None):
    if not re.fullmatch(r"[a-zA-Z0-9._/:-]+@sha256:[a-f0-9]{64}", image) or image.endswith(
        "0" * 64
    ):
        raise ValueError("Qualification requires an immutable manifest image reference")
    rendered = command(["kubectl", "kustomize", str(ROOT / "deploy/k8s/storage-contracts")]).stdout
    documents = list(yaml.safe_load_all(rendered))
    for document in documents:
        if document["kind"] == "PersistentVolumeClaim":
            document["spec"]["accessModes"] = [access_mode]
            if storage_class is not None:
                document["spec"]["storageClassName"] = storage_class
        if document["kind"] == "Pod":
            document["spec"]["containers"][0]["image"] = image
            if document["metadata"]["name"] == "storage-reader" and reader_node is not None:
                document["spec"]["nodeSelector"] = {"kubernetes.io/hostname": reader_node}
    return documents


def concurrent_pods(template, writer_node, reader_node):
    pods = []
    for side, node in (("a", writer_node), ("b", reader_node)):
        pod = deepcopy(template)
        pod["metadata"]["name"] = "storage-concurrent-" + side
        pod["metadata"]["labels"]["storage-contracts/phase"] = "concurrent"
        pod["spec"]["nodeSelector"] = {"kubernetes.io/hostname": node}
        container = pod["spec"]["containers"][0]
        container["args"][0] = "concurrent"
        container["args"].extend(["--side", side])
        pods.append(pod)
    return pods


def pod_evidence(pod):
    return {
        "uid": pod["metadata"]["uid"],
        "node": pod["spec"]["nodeName"],
        "image_id": pod["status"]["containerStatuses"][0]["imageID"],
    }


def verify_concurrent(pods, results):
    a, b = pods
    if not a["node"] or not b["node"] or a["node"] == b["node"] or a["uid"] == b["uid"]:
        raise RuntimeError("Concurrent qualification requires actual distinct-node Pod placement")
    first, second = results
    if (first.get("side"), second.get("side")) != ("a", "b") or not all(
        result.get("lock_exclusion_verified") is True for result in results
    ):
        raise RuntimeError("Concurrent Pods did not verify the shared lock handoff")
    identical = [result["outcomes"]["identical"] for result in results]
    conflict = [result["outcomes"]["conflict"]["outcome"] for result in results]
    if (
        identical[0] != identical[1]
        or identical[0]["outcome"] != "published"
        or sorted(conflict) != ["conflict", "published"]
    ):
        raise RuntimeError("Incomplete concurrent publication evidence")


def run(args) -> None:
    directory = args.output.absolute()
    if ROOT / "var" not in directory.parents or any(
        path.is_symlink() for path in (directory, *directory.parents)
    ):
        raise ValueError("Evidence must be a new nonsymlink directory below repository var/")
    documents = declarations(args.image, args.storage_class, args.access_mode, args.reader_node)
    writer_node = getattr(args, "writer_node", None)
    concurrent = getattr(args, "concurrent", False)
    if concurrent and (
        args.access_mode != "ReadWriteMany"
        or not args.storage_class
        or not writer_node
        or not args.reader_node
        or writer_node == args.reader_node
    ):
        raise ValueError(
            "Concurrent qualification requires explicit RWX CSI and distinct node selectors"
        )
    directory.mkdir(mode=0o700, parents=True, exist_ok=False)
    kubectl = ["kubectl", "--context=" + args.context, "--namespace=" + NAMESPACE]

    def kub(*arguments):
        return command([*kubectl, *arguments])

    if kub("get", "namespace", NAMESPACE, "--ignore-not-found", "-o", "name").stdout.strip():
        raise ValueError("Qualification namespace already exists; preserve previous evidence")
    revision = (
        getattr(args, "revision", None)
        or command(["git", "-C", str(ROOT), "rev-parse", "HEAD"]).stdout.strip()
    )
    if not re.fullmatch(r"[a-f0-9]{40}", revision) or revision == "0" * 40:
        raise ValueError("Qualification requires its actual image source revision")
    for doc in documents:
        if doc["kind"] == "Namespace":
            if doc["metadata"]["name"] != NAMESPACE:
                raise ValueError("Unexpected qualification namespace")
        elif doc["metadata"].get("namespace") != NAMESPACE:
            raise ValueError("Unexpected qualification resource scope")
        if writer_node and doc["kind"] == "Pod" and doc["metadata"]["name"] == "storage-writer":
            doc["spec"]["nodeSelector"] = {"kubernetes.io/hostname": writer_node}
    record(directory / "rendered.yaml", yaml.safe_dump_all(documents, sort_keys=False))

    def create(name, selected):
        path = directory / (name + ".yaml")
        record(path, yaml.safe_dump_all(selected, sort_keys=False))
        kub("create", "-f", str(path))

    def observe(name, marker=None):
        deadline = time.monotonic() + 300
        while time.monotonic() < deadline:
            pod = json.loads(kub("get", "pod", name, "-o", "json").stdout)
            if pod["status"]["phase"] == "Failed":
                record(directory / (name + ".status.json"), json.dumps(pod["status"], indent=2))
                record(directory / (name + ".log"), kub("logs", name, "--limit-bytes=32768").stdout)
                raise RuntimeError("Qualification Pod failed: " + name)
            if marker is not None:
                try:
                    logs = kub("logs", name).stdout
                except subprocess.CalledProcessError:
                    logs = ""
                if marker in logs.splitlines():
                    return pod
            elif pod["status"]["phase"] == "Succeeded":
                return pod
            time.sleep(2)
        raise RuntimeError("Qualification Pod exceeded its deadline: " + name)

    # Exclusive creation closes the namespace check/create race.
    create("namespace", [d for d in documents if d["kind"] == "Namespace"])
    create("common", [d for d in documents if d["kind"] not in {"Pod", "Namespace"}])
    # A WaitForFirstConsumer PVC binds only after the first Pod is scheduled.
    create(
        "writer",
        [d for d in documents if d["kind"] == "Pod" and d["metadata"]["name"] == "storage-writer"],
    )
    writer = observe("storage-writer", "POD_CRASH_READY")
    record(directory / "writer.log", kub("logs", "storage-writer", "--limit-bytes=32768").stdout)
    print("Writer reached the post-rename crash boundary", flush=True)
    pvc = json.loads(kub("get", "pvc", "storage-contracts", "-o", "json").stdout)
    pv = json.loads(kub("get", "pv", pvc["spec"]["volumeName"], "-o", "json").stdout)
    storage_class = pvc["spec"].get("storageClassName")
    storage = (
        json.loads(kub("get", "storageclass", storage_class, "-o", "json").stdout)
        if storage_class
        else {}
    )
    if concurrent and (
        "ReadWriteMany" not in pvc["status"]["accessModes"]
        or "ReadWriteMany" not in pv["spec"]["accessModes"]
        or not pv["spec"].get("csi", {}).get("driver")
    ):
        raise RuntimeError("Concurrent qualification requires an actually bound RWX CSI volume")
    # Normal API deletion waits for kubelet confirmation; never force-finalize.
    kub("delete", "pod", "storage-writer", "--grace-period=1", "--wait=true", "--timeout=60s")
    create(
        "recovery",
        [
            d
            for d in documents
            if d["kind"] == "Pod" and d["metadata"]["name"] == "storage-recovery"
        ],
    )
    recovery = observe("storage-recovery")
    record(
        directory / "recovery.log", kub("logs", "storage-recovery", "--limit-bytes=32768").stdout
    )
    print("New Pod reconciled the same publication intent", flush=True)
    kub("delete", "pod", "storage-recovery", "--wait=true", "--timeout=60s")
    create(
        "reader",
        [d for d in documents if d["kind"] == "Pod" and d["metadata"]["name"] == "storage-reader"],
    )
    reader = observe("storage-reader")
    logs = kub("logs", "storage-reader").stdout
    record(directory / "reader.log", logs)
    result = json.loads(logs.strip().splitlines()[-1])
    if result.get("status") != "STORAGE_CONTRACTS_PASSED":
        raise RuntimeError("Reader did not confirm storage contracts")
    concurrent_evidence = []
    if concurrent:
        template = next(d for d in documents if d["metadata"]["name"] == "storage-recovery")
        publishers = concurrent_pods(template, writer_node, args.reader_node)
        create("concurrent", publishers)
        observed = []
        for publisher in publishers:
            name = publisher["metadata"]["name"]
            observed.append(pod_evidence(observe(name)))
            log = kub("logs", name, "--limit-bytes=32768").stdout
            record(directory / (name + ".log"), log)
            concurrent_evidence.append(json.loads(log.strip().splitlines()[-1]))
        verify_concurrent(observed, concurrent_evidence)
        concurrent_evidence = [
            {**pod, **result} for pod, result in zip(observed, concurrent_evidence, strict=True)
        ]
    sequential = writer["spec"]["nodeName"] != reader["spec"]["nodeName"]
    result.update(
        context=args.context,
        namespace=NAMESPACE,
        image=args.image,
        source_revision=revision,
        storage_class=storage_class,
        storage_binding=storage.get("volumeBindingMode", "Immediate") if storage else None,
        pv_reclaim_policy=pv["spec"]["persistentVolumeReclaimPolicy"],
        access_modes=pvc["spec"]["accessModes"],
        actual_access_modes=pvc["status"]["accessModes"],
        pvc_uid=pvc["metadata"]["uid"],
        pv_uid=pv["metadata"]["uid"],
        csi_driver=pv["spec"].get("csi", {}).get("driver"),
        writer_pod_uid=writer["metadata"]["uid"],
        recovery_pod_uid=recovery["metadata"]["uid"],
        reader_pod_uid=reader["metadata"]["uid"],
        writer_node=writer["spec"]["nodeName"],
        recovery_node=recovery["spec"]["nodeName"],
        reader_node=reader["spec"]["nodeName"],
        pod_evidence={
            "writer": pod_evidence(writer),
            "recovery": pod_evidence(recovery),
            "reader": pod_evidence(reader),
        },
        cross_node_qualified=sequential,  # Backwards-compatible sequential field.
        sequential_cross_node_qualified=sequential,
        concurrent_cross_node_qualified=bool(concurrent_evidence),
        concurrent_publishers=concurrent_evidence,
    )
    record(directory / "result.json", json.dumps(result, indent=2) + "\n")
    print(json.dumps(result), flush=True)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="operation", required=True)
    lock = commands.add_parser("lock-image")
    lock.add_argument("--local-tag", required=True)
    lock.add_argument("--output", type=Path, default=ROOT / "var/k8s-storage-image.txt")
    execute = commands.add_parser("run")
    execute.add_argument("--image", required=True)
    execute.add_argument("--context", default="minikube")
    execute.add_argument("--storage-class")
    execute.add_argument(
        "--access-mode",
        choices=("ReadWriteOnce", "ReadWriteMany", "ReadWriteOncePod"),
        default="ReadWriteOnce",
    )
    execute.add_argument("--reader-node")
    execute.add_argument("--writer-node")
    execute.add_argument("--concurrent", action="store_true")
    execute.add_argument("--revision", help="Source revision of the qualification image")
    execute.add_argument("--output", type=Path, default=ROOT / "var/k8s-storage-contracts")
    args = parser.parse_args()
    if args.operation == "lock-image":
        lock_image(args.local_tag, args.output)
    else:
        run(args)


if __name__ == "__main__":
    main()
