"""Administrator-owned admission reference for the existing Native Serving envelope."""

from __future__ import annotations

import json

from src.infrastructure.deployment.kubernetes_serving import DIGEST, MANAGED


def _literal(value):
    return json.dumps(value, separators=(",", ":"))


def _container_expression():
    env = {
        "ML_RUNTIME_ROLE": 'e.value == "serving"',
        "ML_IMAGE_DIGEST": 'e.value == c.image.split("@")[1]',
        "ML_CODE_REVISION": 'e.value.matches("^[a-f0-9]{40}$")',
        "ML_SERVING_BACKEND": 'e.value == "local"',
        "ML_WAIT_FOR_SCHEMA": 'e.value == "false"',
        "ML_DEPLOYMENT_SPEC_PATH": 'e.value == "/run/model/spec.json"',
        "ML_DEPLOYMENT_SPEC_DIGEST": f"e.value == object.metadata.annotations[{_literal(DIGEST)}]",
    }
    clauses = [
        'c.imagePullPolicy == "IfNotPresent"',
        "c.securityContext.allowPrivilegeEscalation == false",
        "c.securityContext.readOnlyRootFilesystem == true",
        'c.securityContext.capabilities.drop == ["ALL"]',
        "!has(c.securityContext.capabilities.add) || size(c.securityContext.capabilities.add) == 0",
        "!has(c.securityContext.privileged) || !c.securityContext.privileged",
        "!has(c.securityContext.runAsUser) || c.securityContext.runAsUser == 10001",
        "!has(c.securityContext.runAsGroup) || c.securityContext.runAsGroup == 10001",
        "!has(c.securityContext.runAsNonRoot) || c.securityContext.runAsNonRoot",
        "!has(c.securityContext.seccompProfile) || "
        'c.securityContext.seccompProfile.type == "RuntimeDefault"',
        "!has(c.securityContext.seLinuxOptions)",
        "!has(c.securityContext.windowsOptions)",
        '!has(c.securityContext.procMount) || c.securityContext.procMount == "Default"',
        "!has(c.securityContext.appArmorProfile) || "
        'c.securityContext.appArmorProfile.type == "RuntimeDefault"',
        "size(c.envFrom) == 1",
        'c.envFrom[0].configMapRef.name == "ml-runtime"',
        "!has(c.envFrom[0].configMapRef.optional) || !c.envFrom[0].configMapRef.optional",
        "!has(c.envFrom[0].secretRef)",
        '!has(c.envFrom[0].prefix) || c.envFrom[0].prefix == ""',
        f"size(c.env) == {len(env) + 1}",
        *[
            f'c.env.exists(e, e.name == "{name}" && !has(e.valueFrom) && {test})'
            for name, test in env.items()
        ],
        """c.env.exists(e, e.name == "ML_SERVING_POD_UID" &&
          e.valueFrom.fieldRef.fieldPath == "metadata.uid" &&
          (!has(e.valueFrom.fieldRef.apiVersion) || e.valueFrom.fieldRef.apiVersion == "v1") &&
          !has(e.valueFrom.secretKeyRef) && !has(e.valueFrom.configMapKeyRef) &&
          !has(e.valueFrom.resourceFieldRef))""",
        "!has(c.lifecycle)",
        "!has(c.volumeDevices) || size(c.volumeDevices) == 0",
        "!has(c.workingDir) || c.workingDir == ''",
        "!has(c.stdin) || !c.stdin",
        "!has(c.tty) || !c.tty",
        """c.volumeMounts.all(m,
          (!has(m.subPath) || m.subPath == "") &&
          (!has(m.subPathExpr) || m.subPathExpr == "") &&
          (!has(m.mountPropagation) || m.mountPropagation == "None"))""",
        'c.terminationMessagePath == "/dev/termination-log"',
        'c.terminationMessagePolicy == "File"',
    ]
    resources = {
        "requests": {"cpu": "50m", "memory": "256Mi", "ephemeral-storage": "128Mi"},
        "limits": {"cpu": "1", "memory": "1536Mi", "ephemeral-storage": "2Gi"},
    }
    for category, values in resources.items():
        # The OpenAPI CEL checker omits the maps whose values are Kubernetes Quantities.
        quantities = f"dyn(c.resources).{category}"
        clauses.append(
            f"size({quantities}) == {len(values)} && "
            + " && ".join(
                f'quantity({quantities}["{name}"]).compareTo(quantity("{value}")) == 0'
                for name, value in values.items()
            )
        )
    clauses.append("!has(c.resources.claims) || size(c.resources.claims) == 0")
    return " && ".join(f"({clause})" for clause in clauses)


def _mounts(mounts):
    return " && ".join(
        [f"size(c.volumeMounts) == {len(mounts)}"]
        + [
            f'c.volumeMounts.exists(m, m.name == "{name}" && m.mountPath == "{path}" && '
            + (
                "has(m.readOnly) && m.readOnly)"
                if read_only
                else "(!has(m.readOnly) || !m.readOnly))"
            )
            for name, path, read_only in mounts
        ]
    )


def _probe(probe, path):
    field = "c." + probe
    return (
        f'has({field}.httpGet) && {field}.httpGet.path == "{path}"'
        f" && {field}.httpGet.port == 8001"
        f' && (!has({field}.httpGet.host) || {field}.httpGet.host == "")'
        f' && {field}.httpGet.scheme == "HTTP"'
        f" && (!has({field}.httpGet.httpHeaders) || size({field}.httpGet.httpHeaders) == 0)"
        f" && !has({field}.exec) && !has({field}.tcpSocket) && !has({field}.grpc)"
    )


def _volume(name, source, checks):
    return f'p.volumes.exists(v, v.name == "{name}" && has(v.{source}) && {checks})'


def _deployment_rules():
    pod = "object.spec.template.spec"
    label = "object.spec.template.metadata.labels"
    both = [
        ("runtime", "/app/var", False),
        ("tmp", "/tmp", False),
    ]
    init_mounts = _mounts(
        both
        + [
            ("private", "/run/private", False),
            ("foundation", "/foundation", True),
            ("role-source", "/projected/role", True),
            ("ca-source", "/projected/ca", True),
        ]
    )
    main_mounts = _mounts(
        both
        + [
            ("private", "/run/private", True),
            ("spec", "/run/model", True),
        ]
    )
    # The API accepts only one VolumeSource per Volume.
    volumes = [
        "size(p.volumes) == 7",
        _volume(
            "runtime", "emptyDir", 'quantity(v.emptyDir.sizeLimit).compareTo(quantity("2Gi")) == 0'
        ),
        _volume(
            "tmp", "emptyDir", 'quantity(v.emptyDir.sizeLimit).compareTo(quantity("256Mi")) == 0'
        ),
        _volume(
            "private",
            "emptyDir",
            'v.emptyDir.medium == "Memory" && '
            'quantity(v.emptyDir.sizeLimit).compareTo(quantity("1Mi")) == 0',
        ),
    ]
    for name, config_map in (
        ("foundation", '"ml-foundation-files"'),
        ("ca-source", '"mlflow-ca"'),
        ("spec", "object.metadata.name"),
    ):
        volumes.append(
            _volume(
                name,
                "configMap",
                f"v.configMap.name == {config_map} && v.configMap.defaultMode == 292"
                " && (!has(v.configMap.items) || size(v.configMap.items) == 0)"
                " && (!has(v.configMap.optional) || !v.configMap.optional)",
            )
        )
    volumes.append(
        _volume(
            "role-source",
            "secret",
            'v.secret.secretName == "ml-runtime-serving" && v.secret.defaultMode == 288'
            " && (!has(v.secret.items) || size(v.secret.items) == 0)"
            " && (!has(v.secret.optional) || !v.secret.optional)",
        )
    )
    pod_identity = [
        'p.serviceAccountName == "ml-serving"',
        '!has(p.serviceAccount) || p.serviceAccount == "ml-serving"',
        "!p.automountServiceAccountToken",
        "p.terminationGracePeriodSeconds == 40",
        "p.securityContext.runAsNonRoot",
        "p.securityContext.runAsUser == 10001",
        "p.securityContext.runAsGroup == 10001",
        "p.securityContext.fsGroup == 10001",
        'p.securityContext.seccompProfile.type == "RuntimeDefault"',
        "!has(p.securityContext.windowsOptions)",
        "!has(p.securityContext.seLinuxOptions)",
        "!has(p.securityContext.sysctls) || size(p.securityContext.sysctls) == 0",
        "!has(p.securityContext.supplementalGroups) || "
        "size(p.securityContext.supplementalGroups) == 0",
        "!has(p.securityContext.appArmorProfile) || "
        'p.securityContext.appArmorProfile.type == "RuntimeDefault"',
        "!has(p.hostNetwork) || !p.hostNetwork",
        "!has(p.hostPID) || !p.hostPID",
        "!has(p.hostIPC) || !p.hostIPC",
        "!has(p.shareProcessNamespace) || !p.shareProcessNamespace",
        "!has(p.ephemeralContainers) || size(p.ephemeralContainers) == 0",
        "!has(p.imagePullSecrets) || size(p.imagePullSecrets) == 0",
        "!has(p.nodeName) || p.nodeName == ''",
        "!has(p.priorityClassName) || p.priorityClassName == ''",
        "!has(p.runtimeClassName)",
        "!has(p.hostAliases) || size(p.hostAliases) == 0",
        '!has(p.dnsPolicy) || p.dnsPolicy == "ClusterFirst"',
        "!has(p.dnsConfig)",
        '!has(p.restartPolicy) || p.restartPolicy == "Always"',
        "!has(p.resources)",
        "!has(p.schedulingGates) || size(p.schedulingGates) == 0",
        "size(p.initContainers) == 1",
        "size(p.containers) == 1",
    ]
    init = (
        'c.name == "prepare-serving" && c.command == ["python", "/foundation/prepare_runtime.py"]'
        " && (!has(c.args) || size(c.args) == 0) && (!has(c.ports) || size(c.ports) == 0)"
        " && !has(c.startupProbe) && !has(c.readinessProbe) && !has(c.livenessProbe)"
        " && !has(c.restartPolicy) && " + init_mounts
    )
    main = (
        'c.name == "serving" && c.command == ["python", "-m", "bootstrap.deployment_entrypoint"]'
        ' && c.args == ["python", "-m", "bootstrap.ml_serving",'
        ' "--host", "0.0.0.0", "--port", "8001"]'
        ' && size(c.ports) == 1 && c.ports[0].name == "http" && c.ports[0].containerPort == 8001'
        ' && c.ports[0].protocol == "TCP"'
        " && (!has(c.ports[0].hostPort) || c.ports[0].hostPort == 0)"
        ' && (!has(c.ports[0].hostIP) || c.ports[0].hostIP == "")'
        " && "
        + main_mounts
        + " && "
        + " && ".join(
            _probe(field, path)
            for field, path in (
                ("startupProbe", "/health/ready"),
                ("readinessProbe", "/health/ready"),
                ("livenessProbe", "/health/live"),
            )
        )
    )
    return [
        f"""object.spec.replicas == 1 && object.spec.strategy.type == "Recreate" &&
            object.spec.progressDeadlineSeconds == 180 &&
            {label} == object.metadata.labels &&
            (!has(object.spec.template.metadata.annotations) ||
                size(object.spec.template.metadata.annotations) == 0) &&
            object.spec.selector.matchLabels == {label} &&
            (!has(object.spec.selector.matchExpressions) ||
                size(object.spec.selector.matchExpressions) == 0)""",
        "[variables.p].all(p, " + " && ".join(f"({item})" for item in pod_identity + volumes) + ")",
        f"""{pod}.initContainers[0].image == {pod}.containers[0].image &&
            {pod}.containers[0].image in variables.approvedImages &&
            {pod}.initContainers.all(c, {_container_expression()}) &&
            {pod}.containers.all(c, {_container_expression()})""",
        f"{pod}.initContainers.all(c, {init}) && {pod}.containers.all(c, {main})",
    ]


def serving_admission(namespace, approved_images):
    """Match the controller identity even if the request omits every label."""
    name = f"ml-native-serving.{namespace}.ml-system"
    metadata = {"name": name}
    identity = f'''variables.target.metadata.namespace == "{namespace}" &&
        variables.target.metadata.name.matches("^ml-serve-[0-9a-f]{{32}}$") &&
        size(variables.target.metadata.labels) == 4 &&
        variables.target.metadata.labels["{MANAGED}"] == variables.target.metadata.name &&
        variables.target.metadata.labels["app.kubernetes.io/part-of"] == "ml-system" &&
        variables.target.metadata.labels["ml-system/stage"] == "serving" &&
        variables.target.metadata.annotations["{DIGEST}"].matches("^[a-f0-9]{{64}}$") &&
        variables.target.metadata.annotations["{DIGEST}"].startsWith(
            variables.target.metadata.labels["{DIGEST}"]) &&
        size(variables.target.metadata.labels["{DIGEST}"]) == 32'''
    service = """object.spec.type == "ClusterIP" &&
        object.spec.selector == object.metadata.labels &&
        size(object.spec.ports) == 1 &&
        object.spec.ports[0].name == "http" &&
        object.spec.ports[0].protocol == "TCP" &&
        object.spec.ports[0].port == 8001 && object.spec.ports[0].targetPort == 8001 &&
        (!has(object.spec.externalIPs) || size(object.spec.externalIPs) == 0) &&
        (!has(object.spec.clusterIP) || object.spec.clusterIP != "None") &&
        (!has(object.spec.externalName) || object.spec.externalName == "") &&
        (!has(object.spec.publishNotReadyAddresses) || !object.spec.publishNotReadyAddresses) &&
        (!has(object.spec.sessionAffinity) || object.spec.sessionAffinity == "None") &&
        (!has(object.spec.ports[0].nodePort) || object.spec.ports[0].nodePort == 0)"""
    configmap = """object.immutable &&
        size(object.data) == 1 && "spec.json" in object.data &&
        size(object.data["spec.json"]) > 0 && size(object.data["spec.json"]) <= 65536 &&
        (!has(object.binaryData) || size(object.binaryData) == 0)"""
    # Separate schemas allow the API server to type-check each kind's CEL.
    for kind, group, version, expressions in (
        ("deployments", "apps", "v1", _deployment_rules()),
        ("services", "", "v1", [service]),
        ("configmaps", "", "v1", [configmap]),
    ):
        policy_name = name + "." + kind
        owners = (
            "(!has(object.metadata.ownerReferences) || size(object.metadata.ownerReferences) == 0)"
            if kind == "deployments"
            else """has(object.metadata.ownerReferences) &&
                 size(object.metadata.ownerReferences) == 1 &&
                 object.metadata.ownerReferences.all(owner,
                    owner.apiVersion == "apps/v1" &&
                    owner.kind == "Deployment" &&
                    owner.name == object.metadata.name &&
                    has(owner.uid) &&
                    owner.uid.matches("^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$") &&
                    owner.uid != "00000000-0000-0000-0000-000000000000" &&
                    has(owner.controller) && owner.controller &&
                    has(owner.blockOwnerDeletion) && !owner.blockOwnerDeletion)"""
        )
        variables = [
            {"name": "target", "expression": 'request.operation == "DELETE" ? oldObject : object'},
        ]
        if kind == "deployments":
            variables.extend(
                [
                    {
                        "name": "p",
                        "expression": 'request.operation == "CREATE"'
                        " ? object.spec.template.spec : null",
                    },
                    {"name": "approvedImages", "expression": _literal(approved_images)},
                ]
            )
        yield {
            "apiVersion": "admissionregistration.k8s.io/v1",
            "kind": "ValidatingAdmissionPolicy",
            "metadata": {**metadata, "name": policy_name},
            "spec": {
                "failurePolicy": "Fail",
                "matchConstraints": {
                    "resourceRules": [
                        {
                            "apiGroups": [group],
                            "apiVersions": [version],
                            "resources": [kind],
                            "operations": ["CREATE", "UPDATE", "DELETE"],
                            "scope": "Namespaced",
                        }
                    ]
                },
                "matchConditions": [
                    {
                        "name": "control-identity",
                        "expression": "request.userInfo.username == "
                        f'"system:serviceaccount:{namespace}:ml-control"',
                    }
                ],
                "variables": variables,
                "validations": [
                    {
                        "expression": identity,
                        "message": "Controller requires generated Serving identity",
                    },
                    {
                        "expression": 'request.operation != "UPDATE"',
                        "message": "Serving resources are immutable",
                    },
                    {
                        "expression": f"""request.operation != "CREATE" ||
                        (size(object.metadata.annotations) == 1 &&
                         {owners} &&
                         (!has(object.metadata.finalizers) ||
                            size(object.metadata.finalizers) == 0))""",
                        "message": "Unexpected generated Serving metadata",
                    },
                    *[
                        {
                            "expression": 'request.operation != "CREATE" || (' + expr + ")",
                            "message": "Resource is outside the approved Native Serving envelope",
                        }
                        for expr in expressions
                    ],
                ],
            },
        }
        yield {
            "apiVersion": "admissionregistration.k8s.io/v1",
            "kind": "ValidatingAdmissionPolicyBinding",
            "metadata": {"name": policy_name},
            "spec": {"policyName": policy_name, "validationActions": ["Deny"]},
        }
