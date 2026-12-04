import { useEffect, useState } from "react";
import type { TrainingBinding, TrainingJobDetailResponse, TrainingJobSpec, TrainingMetrics } from "../../api/management/client";
import { PROTECTED_RESOURCE_SCOPES as scopes, invalidateProtectedScopes } from "../../shared/query/queryConventions";
import { Button, ResourceTable, RoleHandoffCard } from "../../shared/ui";
import { DatasetPageControls, DatasetReadState, useDatasetRead, utc, workspacePage, type DatasetWorkspaceProps } from "../datasets/workspaceReads";
import { invalidTrainingEvidence, trainingBindingRef, validTrainingAttempts, validTrainingEvaluation, validTrainingMetrics } from "./trainingDomain";

export function TrainingAttempts(props: DatasetWorkspaceProps & { job: TrainingJobDetailResponse }) {
  const { job } = props;
  const attempts = useDatasetRead(props, { ...scopes.trainingAttempts, qualifiers: [job.job_id, job.attempt_id, job.revision] }, async options => {
    const response = await props.runtime.managementClient.listTrainingAttempts(job.job_id, options);
    if (!validTrainingAttempts(response.data)) invalidTrainingEvidence(response);
    return response.data;
  });
  return <section className="ml-card">
    <h2>Execution attempts</h2>
    <p>Heartbeats record SQL activity. Current attempt · <code>{job.attempt_id}</code></p>
    <DatasetReadState {...attempts} />
    {attempts.view.data && <ResourceTable caption="Recorded execution attempts" rows={attempts.view.data} getRowKey={row => row.attempt_id}
      columns={[
        { key: "number", header: "Number", render: row => row.number },
        { key: "id", header: "Attempt ID", render: row => <>{row.attempt_id} {row.attempt_id === job.attempt_id && "(current)"}</> },
        { key: "state", header: "State", render: row => row.state },
        { key: "phase", header: "Phase", render: row => row.phase },
        { key: "heartbeat", header: "Recorded heartbeat (UTC)", render: row => row.heartbeat_at === null ? "Unavailable" : utc(row.heartbeat_at) },
      ]} />}
  </section>;
}

export function TrainingMetricsPanel(props: DatasetWorkspaceProps & { job: TrainingJobDetailResponse }) {
  const { job } = props;
  const metrics = useDatasetRead(props, {
    ...scopes.trainingMetrics, qualifiers: [job.job_id, job.attempt_id, job.revision],
  }, async options => {
    const response = await props.runtime.managementClient.getTrainingMetrics(job.job_id, options);
    if (!validTrainingMetrics(response.data, job.job_id, job.attempt_id)) invalidTrainingEvidence(response);
    return { samples: response.data.samples, status: response.data.status, readAt: new Date().toISOString() };
  });
  const data = metrics.view.data;
  return <section className="ml-card" data-testid="training-metrics">
    <h2>Recorded training metrics</h2>
    <p>Attempt · <code>{job.attempt_id}</code></p>
    <Button variant="secondary" onClick={metrics.refresh}>Refresh metrics</Button>
    <DatasetReadState {...metrics} />
    {data && <>
      <p>Last successful read · <time dateTime={data.readAt}>{data.readAt}</time></p>
      {data.status === "unknown" ? <p>No metrics have been recorded for this attempt.</p> : <MetricValues samples={data.samples} />}
    </>}
  </section>;
}

function MetricValues({ samples }: { samples: TrainingMetrics["samples"] }) {
  const names = [...new Set(samples.flatMap(sample => Object.keys(sample.values)))].sort();
  const [selectedMetric, setSelectedMetric] = useState("");
  const metric = names.includes(selectedMetric) ? selectedMetric : names[0]!;
  const points = samples.flatMap(sample => Object.hasOwn(sample.values, metric) ?
    [{ step: sample.step, value: sample.values[metric]! }] : []);
  const latest = points.at(-1)!;
  const magnitude = Math.max(1, ...points.map(point => Math.abs(point.value)));
  const min = Math.min(...points.map(point => point.value / magnitude));
  const max = Math.max(...points.map(point => point.value / magnitude));
  const start = points[0]!.step;
  const coordinates = points.map(point => ({
    step: point.step,
    x: 16 + (point.step - start) / Math.max(1, latest.step - start) * 448,
    y: 122 - (min === max ? 0.5 : (point.value / magnitude - min) / (max - min)) * 106,
  }));
  return <>
    <label>Metric <select className="ml-input" value={metric} onChange={event => setSelectedMetric(event.target.value)}>
      {names.map(name => <option key={name} value={name}>{name}</option>)}
    </select></label>
    <p>Latest {metric} · {latest.value} (epoch index {latest.step})</p>
    <svg viewBox="0 0 480 140" width="480" style={{ maxWidth: "100%" }} role="img" aria-label={`${metric} by recorded epoch index. Exact values follow in the table.`}>
      <path d="M16 10V122H470" stroke="currentColor" fill="none" />
      {coordinates.map(({ step, x, y }, index) => {
        const previous = coordinates[index - 1];
        return <g key={step}>
          {previous && previous.step + 1 === step && <line x1={previous.x} y1={previous.y} x2={x} y2={y} stroke="currentColor" />}
          <circle cx={x} cy={y} r="2" fill="currentColor" />
        </g>;
      })}
    </svg>
    <ResourceTable caption={`${metric} at recorded epoch indices`} rows={points} getRowKey={row => String(row.step)}
      columns={[
        { key: "step", header: "Epoch index", render: row => row.step },
        { key: "value", header: metric, render: row => row.value },
      ]} />
  </>;
}

export function TrainingOutcome(props: DatasetWorkspaceProps & {
  spec: TrainingJobSpec; job: TrainingJobDetailResponse; bindingId: string; requestId: string | null;
}) {
  const { bindingId, job, runtime, session } = props;
  const binding = useDatasetRead(props, {
    ...scopes.trainingBinding, qualifiers: [job.job_id, bindingId],
  }, async options => {
    const response = await runtime.managementClient.getTrainingBinding(bindingId, options);
    const ref = trainingBindingRef(response.data, bindingId);
    if (!ref) return invalidTrainingEvidence(response);
    return { ref, data: response.data };
  });
  const verifiedBinding = binding.view.data?.ref.binding_id;
  useEffect(() => {
    if (!verifiedBinding || !session.principal) return;
    void invalidateProtectedScopes({ queryCache: runtime.queryCache, principal: session.principal,
      initiatingEpoch: session.epoch, targets: [scopes.modelBindings] });
  }, [verifiedBinding, runtime.queryCache, session]);
  const ref = binding.view.data?.ref;
  return <section className="ml-card">
    <h2>Registered model binding</h2>
    <DatasetReadState {...binding} />
    {ref && binding.view.data && <>
      <dl>
        <dt>Binding ID</dt><dd>{ref.binding_id}</dd>
        <dt>Registered model</dt><dd>{ref.registered_name} @ {ref.model_version}</dd>
        <dt>Manifest digest</dt><dd><code>{ref.manifest_digest}</code></dd>
      </dl>
      <RoleHandoffCard title="Model Registry handoff" targetRoleLabel="Model Registry and Governance"
        resources={[ref]} requestId={props.requestId} testId="training-model-handoff"
        destinationUrl={`/studio/models/${ref.binding_id}`} destinationLabel="Open in Model Registry"
        nextStepDescription="Copy the verified binding reference or open it in Model Registry for governance review. Evaluation and human approval are separate decisions." />
      <TrainingEvaluations {...props} binding={binding.view.data.data} />
    </>}
  </section>;
}

function TrainingEvaluations(props: DatasetWorkspaceProps & {
  spec: TrainingJobSpec; binding: TrainingBinding; job: TrainingJobDetailResponse;
}) {
  const [offset, setOffset] = useState(0);
  const { binding, spec, job } = props;
  const evaluation = useDatasetRead(props, {
    ...scopes.trainingEvaluations, qualifiers: [job.job_id, binding.binding_id, spec.spec_digest, offset],
  }, async options => {
    const response = await props.runtime.managementClient.listTrainingEvaluations(binding.binding_id, offset, options);
    const page = workspacePage(response.data, offset);
    if (page.items.some(record => !validTrainingEvaluation(record, binding, spec)) ||
      new Set(page.items.map(row => row.evaluation_id)).size !== page.items.length) invalidTrainingEvidence(response);
    return page;
  });
  const page = evaluation.view.data;
  return <section>
    <h3>Persisted evaluation evidence</h3>
    <p>Evaluation decisions apply to the recorded policy. Human approval is a separate governance action.</p>
    <Button variant="secondary" onClick={evaluation.refresh}>Refresh evaluation evidence</Button>
    <DatasetReadState {...evaluation} />
    {page && <ResourceTable caption="Evaluation decisions for this binding" rows={page.items} getRowKey={row => row.evaluation_id}
      emptyTitle="No persisted evaluation on this page"
      columns={[
        { key: "evaluation", header: "Evaluation ID", render: row => row.evaluation_id },
        { key: "decision", header: "Policy decision", render: row => row.decision },
        { key: "policy", header: "Policy / evaluator", render: row => `${row.policy_version} / ${row.evaluator_version}` },
        { key: "dataset", header: "Dataset digest", render: row => <code className="ml-dataset-evidence">{row.dataset_digest}</code> },
        { key: "report", header: "Report digest", render: row => <code className="ml-dataset-evidence">{row.report_digest}</code> },
        { key: "metrics", header: "Evaluation metrics", render: row => <pre className="ml-dataset-evidence">{JSON.stringify(row.metrics, null, 2)}</pre> },
        { key: "created", header: "Created (UTC)", render: row => utc(row.created_at) },
      ]} footer={<DatasetPageControls offset={offset} next={page.continuation.kind === "offset" ? page.continuation.nextOffset : null} onPage={setOffset} />} />}
  </section>;
}
