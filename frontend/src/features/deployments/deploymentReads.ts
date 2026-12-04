import { useQueryClient } from "@tanstack/react-query";
import type { DeploymentDetail, ManagementEndpoint, RequestOptions } from "../../api/management/client";
import { TransportError } from "../../api/transport/httpClient";
import {
  buildScopedProtectedQueryKey, PROTECTED_RESOURCE_SCOPES as scopes, type ProtectedResourceScope,
} from "../../shared/query/queryConventions";
import { useDatasetRead, workspacePage, type DatasetWorkspaceProps } from "../datasets/workspaceReads";
import { hasDeploymentReadPermission, rejectDeploymentEvidence, validDeploymentDetail, validDeploymentPage, validManagementEndpoint } from "./deploymentDomain";

// Use the same scoped QueryClient as the read. Confirm handlers also check the live query
// so a refresh starting before React paints the pending state can invalidate a review.
export function useDeploymentRead<T>(
  props: DatasetWorkspaceProps, scope: ProtectedResourceScope,
  read: (options: RequestOptions) => Promise<T>, enabled = true,
) {
  const client = useQueryClient();
  const allowed = enabled && hasDeploymentReadPermission(props.session);
  const result = useDatasetRead(props, scope, read, allowed);
  const current = () => {
    const query = client.getQueryState(buildScopedProtectedQueryKey(props.session, scope));
    return result.view.kind === "authorized" && query?.status === "success" &&
      query.fetchStatus === "idle" && query.data === result.view.data;
  };
  return { ...result, current, refresh: () => { if (allowed) result.refresh(); } };
}

export async function readDeployment(props: DatasetWorkspaceProps, id: string, options: RequestOptions) {
  const response = await props.runtime.managementClient.getDeployment(id, options);
  if (!validDeploymentDetail(response.data, id)) rejectDeploymentEvidence(response);
  return response;
}

export async function readRoute(props: DatasetWorkspaceProps, id: string, options: RequestOptions) {
  const response = await props.runtime.managementClient.getDeploymentEndpoint(id, options);
  if (!validManagementEndpoint(response.data, id)) rejectDeploymentEvidence(response);
  return response;
}

export async function readHistory(props: DatasetWorkspaceProps, id: string, offset: number, options: RequestOptions) {
  const response = await props.runtime.managementClient.listDeploymentHistory(id, offset, options);
  const page = workspacePage(response.data, offset);
  if (!validDeploymentPage(page.items, id)) rejectDeploymentEvidence(response);
  return page;
}

export function useRoute(props: DatasetWorkspaceProps, id: string, enabled = true, allowAbsent = false) {
  return useDeploymentRead(props, { ...scopes.managementEndpoints, qualifiers: [id, allowAbsent] },
    async options => allowMissing(allowAbsent, async () => (await readRoute(props, id, options)).data), enabled);
}

export function useHistory(props: DatasetWorkspaceProps, id: string, offset: number, enabled = true, allowAbsent = false) {
  return useDeploymentRead(props, { ...scopes.deploymentHistory, qualifiers: [id, offset, allowAbsent] },
    async options => allowMissing(allowAbsent, () => readHistory(props, id, offset, options)), enabled);
}

async function allowMissing<T extends ManagementEndpoint | Awaited<ReturnType<typeof readHistory>>>(allow: boolean, read: () => Promise<T>) {
  try {
    return { record: await read() };
  } catch (error) {
    if (allow && error instanceof TransportError && error.status === 404) return { record: null };
    throw error;
  }
}

export function useDeploymentDetail(props: DatasetWorkspaceProps, id: string, enabled = true) {
  return useDeploymentRead<DeploymentDetail>(props, { ...scopes.deploymentDetail, qualifiers: [id] },
    async options => (await readDeployment(props, id, options)).data, enabled);
}
