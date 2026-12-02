/** Public barrel for FE-PR04 shared presentation primitives (consumed by Shell and Agent B features). */

export { AppShell, type AppShellProps } from "./AppShell";
export { Breadcrumb, type BreadcrumbProps } from "./Breadcrumb";
export { Button, type ButtonProps, type ButtonSize, type ButtonVariant } from "./Button";
export { ConfirmDialog, type ConfirmDialogProps } from "./ConfirmDialog";
export { FieldPrimitive, type FieldPrimitiveProps } from "./FieldPrimitive";
export { PageHeader, type PageHeaderProps } from "./PageHeader";
export {
  ResourceDetailLayout,
  type ResourceDetailLayoutProps,
  type ResourceMetadataRow,
} from "./ResourceDetailLayout";
export {
  ResourceTable,
  type ResourceTableColumn,
  type ResourceTableProps,
} from "./ResourceTable";
export {
  DiagnosticReference,
  EmptyState,
  ErrorState,
  ForbiddenState,
  LoadingState,
  NotFoundState,
  PlannedFeatureNotice,
  UnavailableState,
  type DiagnosticReferenceProps,
} from "./StateViews";
export { StatusIndicator, type StatusIndicatorProps, type StatusTone } from "./StatusIndicator";
