/** Public barrel for FE-PR04 / FE-PR05 shared presentation and workflow primitives. */

export { AccountMenu, type AccountMenuProps } from "./AccountMenu";
export { AppShell, type AppShellProps } from "./AppShell";
export { Breadcrumb, type BreadcrumbProps } from "./Breadcrumb";
export { Button, type ButtonProps, type ButtonSize, type ButtonVariant } from "./Button";
export { ConfigSchemaEditor, type ConfigSchemaEditorProps } from "./ConfigSchemaEditor";
export { ConfirmDialog, type ConfirmDialogProps } from "./ConfirmDialog";
export { FieldPrimitive, type FieldPrimitiveProps } from "./FieldPrimitive";
export { PageHeader, type PageHeaderProps } from "./PageHeader";
export {
  ResourceDetailLayout,
  type ResourceDetailLayoutProps,
  type ResourceMetadataRow,
} from "./ResourceDetailLayout";
export {
  ResourcePicker,
  type ResourceEligibility,
  type ResourcePickerLoadStatus,
  type ResourcePickerProps,
} from "./ResourcePicker";
export {
  ResourceTable,
  type ResourceTableColumn,
  type ResourceTableProps,
} from "./ResourceTable";
export { RoleHandoffCard, type RoleHandoffCardProps } from "./RoleHandoffCard";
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
