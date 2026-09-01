import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { I18nText } from '../i18n';
import {
  ManagedModOperation,
  ManagedModPreview,
  ManagedModPreviewFile,
  ManagedModState,
  ManagedModStatus,
  ManagedModTarget,
  ProjectKind,
  ProjectSummary,
  VersionPart,
} from '../types';
import { vscode } from '../vscode';
import { NumberSelect } from './NumberSelect';

interface Props {
  t: I18nText;
  managedIndex: number;
  statePayload: unknown;
  hasChanges: boolean;
  onBack: () => void;
}

const isRecord = (value: unknown): value is Record<string, unknown> => (
  typeof value === 'object' && value !== null && !Array.isArray(value)
);

const normalizeStringList = (value: unknown): string[] => (
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
);

const normalizeStatus = (value: unknown): ManagedModStatus | undefined => {
  if (
    value === 'idle' || value === 'loading' || value === 'ready' ||
    value === 'busy' || value === 'unavailable' || value === 'error'
  ) return value;
  return undefined;
};

const normalizeOperation = (value: unknown): ManagedModOperation | undefined => {
  if (
    value === 'inspect' || value === 'bump-version' || value === 'regenerate-uuids' ||
    value === 'apply-preview'
  ) return value;
  return undefined;
};

const normalizeVersionPart = (value: unknown): VersionPart | undefined => {
  if (value === 'patch' || value === 'minor' || value === 'major') return value;
  return undefined;
};

const normalizeProjectKind = (value: unknown): ProjectKind => {
  if (value === 'addon' || value === 'map' || value === 'pack') return value;
  if (value === 'single_pack' || value === 'single-pack') return 'pack';
  return 'unknown';
};

const normalizeProject = (value: unknown): ProjectSummary | undefined => {
  if (!isRecord(value)) return undefined;
  const behaviorPackCount = value.behaviorPackCount ?? value.behavior_pack_count;
  const resourcePackCount = value.resourcePackCount ?? value.resource_pack_count;
  const version = value.version;
  return {
    name: typeof value.name === 'string' ? value.name : undefined,
    kind: normalizeProjectKind(value.kind ?? value.type),
    behaviorPackCount: typeof behaviorPackCount === 'number' ? behaviorPackCount : 0,
    resourcePackCount: typeof resourcePackCount === 'number' ? resourcePackCount : 0,
    version: typeof version === 'string' || (
      Array.isArray(version) && version.every((part) => typeof part === 'number')
    ) ? version as string | number[] : undefined,
    issues: normalizeStringList(value.issues ?? value.problems),
    warnings: normalizeStringList(value.warnings),
  };
};

const normalizeTarget = (value: unknown): ManagedModTarget | undefined => {
  if (!isRecord(value)) return undefined;
  const label = value.label;
  const configuredPath = value.configuredPath ?? value.configured_path;
  const resolvedPath = value.resolvedPath ?? value.resolved_path ?? value.path;
  return {
    label: typeof label === 'string' ? label : '',
    configuredPath: typeof configuredPath === 'string' ? configuredPath : '',
    resolvedPath: typeof resolvedPath === 'string' ? resolvedPath : '',
    external: value.external === true,
  };
};

const normalizePreviewFile = (value: unknown, fallbackIndex: number): ManagedModPreviewFile | undefined => {
  if (!isRecord(value) || typeof value.path !== 'string') return undefined;
  return {
    index: typeof value.index === 'number' ? value.index : fallbackIndex,
    path: value.path,
    viewed: value.viewed === true,
  };
};

const normalizePreview = (value: unknown): ManagedModPreview | undefined => {
  if (!isRecord(value)) return undefined;
  const id = value.id ?? value.previewId ?? value.preview_id;
  const operation = value.operation;
  if (
    typeof id !== 'string' ||
    (operation !== 'bump-version' && operation !== 'regenerate-uuids')
  ) return undefined;
  const files = Array.isArray(value.files)
    ? value.files
      .map((file, index) => normalizePreviewFile(file, index))
      .filter((file): file is ManagedModPreviewFile => file !== undefined)
    : [];
  const viewedCount = typeof value.viewedCount === 'number'
    ? value.viewedCount
    : files.filter((file) => file.viewed).length;
  const unviewedCount = typeof value.unviewedCount === 'number'
    ? value.unviewedCount
    : Math.max(0, files.length - viewedCount);
  return {
    id,
    operation,
    versionPart: normalizeVersionPart(value.versionPart ?? value.version_part),
    files,
    viewedCount,
    unviewedCount,
  };
};

const createInitialState = (managedIndex: number): ManagedModState => ({
  status: 'loading',
  hasWorkspace: true,
  busy: false,
  managedIndex,
  hasUnsavedDocuments: false,
  unsavedDocumentPaths: [],
});

const normalizeState = (
  payload: unknown,
  current: ManagedModState,
  managedIndex: number,
): ManagedModState => {
  if (!isRecord(payload)) return current;
  const target = normalizeTarget(payload.target);
  const project = normalizeProject(payload.project ?? payload.summary);
  const preview = normalizePreview(payload.preview);
  const status = normalizeStatus(payload.status) ?? current.status;
  return {
    status,
    hasWorkspace: typeof payload.hasWorkspace === 'boolean'
      ? payload.hasWorkspace
      : typeof payload.workspaceAvailable === 'boolean'
        ? payload.workspaceAvailable
        : current.hasWorkspace,
    busy: typeof payload.busy === 'boolean' ? payload.busy : status === 'busy',
    operation: normalizeOperation(payload.operation),
    managedIndex: typeof payload.managedIndex === 'number'
      ? payload.managedIndex
      : typeof payload.index === 'number'
        ? payload.index
        : managedIndex,
    target,
    project,
    preview,
    message: typeof payload.message === 'string' ? payload.message : undefined,
    errorCode: typeof payload.errorCode === 'string'
      ? payload.errorCode
      : typeof payload.error_code === 'string'
        ? payload.error_code
        : undefined,
    hasUnsavedDocuments: typeof payload.hasUnsavedDocuments === 'boolean'
      ? payload.hasUnsavedDocuments
      : typeof payload.has_unsaved_documents === 'boolean'
        ? payload.has_unsaved_documents
        : false,
    unsavedDocumentPaths: normalizeStringList(
      payload.unsavedDocumentPaths ?? payload.unsaved_document_paths,
    ),
  };
};

const formatVersion = (version: string | number[] | undefined, fallback: string) => {
  if (typeof version === 'string' && version.trim()) return version;
  if (Array.isArray(version) && version.length > 0) return version.join('.');
  return fallback;
};

const focusWhenReady = (element: HTMLElement | null) => {
  window.requestAnimationFrame(() => element?.focus({ preventScroll: true }));
};

export const ManagedMod: React.FC<Props> = ({
  t,
  managedIndex,
  statePayload,
  hasChanges,
  onBack,
}) => {
  const [state, setState] = useState<ManagedModState>(() => createInitialState(managedIndex));
  const [versionPart, setVersionPart] = useState<VersionPart>('patch');
  const [staleResolving, setStaleResolving] = useState(false);
  const [staleAcknowledgedId, setStaleAcknowledgedId] = useState<string | undefined>(undefined);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const statusRef = useRef<HTMLDivElement>(null);
  const versionTriggerRef = useRef<HTMLButtonElement>(null);
  const uuidTriggerRef = useRef<HTMLButtonElement>(null);
  const staleCancelRef = useRef<HTMLButtonElement>(null);
  const staleReviewRef = useRef<HTMLButtonElement>(null);
  const staleApproveRef = useRef<HTMLButtonElement>(null);
  const staleKeyRef = useRef<string | undefined>(undefined);
  const previewActionPendingRef = useRef(false);
  const previewTriggerRef = useRef<HTMLButtonElement | null>(null);
  const approveDispatchGuardRef = useRef(false);

  useEffect(() => {
    setState((current) => normalizeState(statePayload, current, managedIndex));
    if (isRecord(statePayload) && statePayload.busy !== true && statePayload.status !== 'busy') {
      setStaleResolving(false);
    }
  }, [managedIndex, statePayload]);

  useEffect(() => {
    focusWhenReady(headingRef.current);
  }, []);

  const previewIsStale = state.errorCode === 'preview_stale' && Boolean(state.preview);
  const staleDialogOpen = previewIsStale && state.preview?.id !== staleAcknowledgedId;

  useEffect(() => {
    const staleKey = previewIsStale ? state.preview?.id : undefined;
    if (staleKey && staleKey !== staleKeyRef.current) {
      setStaleAcknowledgedId(undefined);
      setStaleResolving(false);
      focusWhenReady(staleCancelRef.current);
    } else if (!staleKey && staleKeyRef.current) {
      setStaleResolving(false);
    }
    staleKeyRef.current = staleKey;
  }, [previewIsStale, state.preview?.id]);

  useEffect(() => {
    if (!previewActionPendingRef.current || state.busy || state.preview) return;
    previewActionPendingRef.current = false;
    focusWhenReady(previewTriggerRef.current ?? statusRef.current ?? headingRef.current);
  }, [state.busy, state.preview]);

  const errorCode = state.errorCode ?? '';
  const configurationDirty = hasChanges || errorCode === 'configuration_dirty' || errorCode === 'config_dirty';
  const documentsDirty = Boolean(state.hasUnsavedDocuments) ||
    errorCode === 'unsaved_documents' || errorCode === 'document_dirty';
  const protocolMismatch = errorCode === 'protocol_mismatch';
  const backendUnavailable = errorCode === 'backend_unavailable' || state.status === 'unavailable';
  const invalidProject = [
    'invalid_target',
    'invalid_manifest',
    'invalid_project',
    'project_not_found',
    'not_a_directory',
  ].includes(errorCode) || Boolean(state.project?.issues.length);
  const disabledReason = useMemo(() => {
    if (!state.hasWorkspace) return t.projectNoWorkspace;
    if (configurationDirty) return t.projectSaveBeforeOperations;
    if (documentsDirty) return t.projectSaveDirtyDocuments;
    if (protocolMismatch) return t.projectProtocolMismatch;
    if (backendUnavailable) return t.projectBackendUnavailable;
    if (invalidProject) return t.managedModInvalidTarget;
    if (state.busy) return t.projectBusyHint;
    if (state.status === 'loading' || state.status === 'idle') return t.projectScanning;
    if (state.status === 'error' && !previewIsStale) return state.message || t.projectInspectFailed;
    if (!state.target || !state.project) return t.managedModInvalidTarget;
    return undefined;
  }, [
    backendUnavailable,
    configurationDirty,
    documentsDirty,
    errorCode,
    invalidProject,
    previewIsStale,
    protocolMismatch,
    state,
    t,
  ]);

  const previewLockReason = state.preview ? t.managedModPreviewActive : undefined;
  const operationsDisabledReason = disabledReason ?? previewLockReason;
  const operationsDisabled = Boolean(operationsDisabledReason);
  const refreshDisabledReason = (() => {
    if (!state.hasWorkspace) return t.projectNoWorkspace;
    if (configurationDirty) return t.projectSaveBeforeOperations;
    if (documentsDirty) return t.projectSaveDirtyDocuments;
    if (protocolMismatch) return t.projectProtocolMismatch;
    if (backendUnavailable) return t.projectBackendUnavailable;
    if (state.busy) return t.projectBusyHint;
    if (state.preview) return t.managedModPreviewActive;
    return undefined;
  })();

  const busyLabel = (() => {
    if (state.operation === 'regenerate-uuids') {
      return previewActionPendingRef.current ? t.managedModApplyingPreview : t.managedModGenerateUuidDiff;
    }
    if (state.operation === 'bump-version' || state.operation === 'apply-preview') {
      return previewActionPendingRef.current ? t.managedModApplyingPreview : t.managedModGenerateVersionDiff;
    }
    return t.projectScanning;
  })();

  const statusMessage = state.busy
    ? busyLabel
    : previewIsStale
      ? t.managedModStaleTitle
      : disabledReason ?? state.message ?? (state.preview ? t.managedModPreviewActive : undefined);
  const statusIsError = !state.busy && Boolean(
    previewIsStale || protocolMismatch || backendUnavailable || invalidProject ||
    state.status === 'error' || !state.hasWorkspace,
  );
  const statusDetail = state.message && state.message !== statusMessage ? state.message : undefined;

  const projectKindLabel = (() => {
    switch (state.project?.kind) {
      case 'addon': return t.projectTypeAddon;
      case 'map': return t.projectTypeMap;
      case 'pack': return t.projectTypePack;
      default: return t.projectTypeUnknown;
    }
  })();

  const issues = [
    ...(state.project?.issues ?? []).map((text) => ({ text, error: true })),
    ...(state.project?.warnings ?? []).map((text) => ({ text, error: false })),
  ];

  const generateVersionPreview = () => {
    previewTriggerRef.current = versionTriggerRef.current;
    vscode.postMessage({ type: 'generateVersionPreview', part: versionPart });
  };

  const generateUuidPreview = () => {
    previewTriggerRef.current = uuidTriggerRef.current;
    vscode.postMessage({ type: 'generateUuidPreview' });
  };

  const cancelPreview = useCallback(() => {
    const previewId = state.preview?.id;
    previewActionPendingRef.current = true;
    setStaleResolving(true);
    vscode.postMessage({ type: 'cancelPreview', ...(previewId ? { previewId } : {}) });
  }, [state.preview?.id]);

  const approvePreview = useCallback(() => {
    if (!state.preview || approveDispatchGuardRef.current) return;
    approveDispatchGuardRef.current = true;
    window.setTimeout(() => {
      approveDispatchGuardRef.current = false;
    }, 500);
    previewActionPendingRef.current = true;
    vscode.postMessage({ type: 'approvePreview', previewId: state.preview.id });
  }, [state.preview]);

  const openPreviewDiff = (file: ManagedModPreviewFile) => {
    if (!state.preview) return;
    vscode.postMessage({
      type: 'openPreviewDiff',
      previewId: state.preview.id,
      fileIndex: file.index,
    });
  };

  const reviewStalePreview = () => {
    if (!state.preview) return;
    setStaleAcknowledgedId(state.preview.id);
    window.requestAnimationFrame(() => {
      const firstFile = document.querySelector<HTMLButtonElement>(
        '.managed-mod-preview-file.unviewed, .managed-mod-preview-file',
      );
      firstFile?.focus({ preventScroll: true });
    });
  };

  const trapDialogFocus = (
    event: React.KeyboardEvent,
    first: HTMLButtonElement | null,
    last: HTMLButtonElement | null,
  ) => {
    if (event.key !== 'Tab') return;
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last?.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first?.focus();
    }
  };

  const previewApprovalDisabledReason = (() => {
    if (configurationDirty) return t.projectSaveBeforeOperations;
    if (documentsDirty) return t.projectSaveDirtyDocuments;
    if (protocolMismatch) return t.projectProtocolMismatch;
    if (backendUnavailable) return t.projectBackendUnavailable;
    if (state.busy) return t.projectBusyHint;
    return undefined;
  })();
  return (
    <div className="managed-mod-page">
      <header className="managed-mod-toolbar">
        <button
          type="button"
          className="managed-mod-back"
          onClick={onBack}
          aria-label={t.managedModBack}
        >
          <span className="codicon codicon-arrow-left" aria-hidden="true"></span>
          <span>{t.managedModBack}</span>
        </button>
        <h1 ref={headingRef} tabIndex={-1}>{t.managedModTitle}</h1>
        <button
          type="button"
          className="btn-icon"
          disabled={Boolean(refreshDisabledReason)}
          onClick={() => vscode.postMessage({ type: 'refreshManagedMod' })}
          title={refreshDisabledReason ?? t.projectRefresh}
          aria-label={refreshDisabledReason ?? t.projectRefresh}
        >
          <span
            className={`codicon ${state.busy && state.operation === 'inspect' ? 'codicon-loading' : 'codicon-refresh'}`}
            aria-hidden="true"
          ></span>
        </button>
      </header>

      <main className="managed-mod-content" aria-busy={state.busy}>
        {(state.target || state.project) && (
          <section className="managed-mod-summary" aria-labelledby="managed-mod-name">
            <div className="managed-mod-summary-heading">
              <span className="project-kind-badge">{projectKindLabel}</span>
              <h2 id="managed-mod-name" title={state.project?.name ?? state.target?.label}>
                {state.project?.name || state.target?.label || t.projectCurrentWorkspace}
              </h2>
              {state.target?.external && (
                <span className="managed-mod-external-badge">{t.managedModExternalPath}</span>
              )}
            </div>
            <dl className="managed-mod-details">
              <div className="managed-mod-path-detail">
                <dt>{t.managedModConfiguredPath}</dt>
                <dd title={state.target?.configuredPath}><code>{state.target?.configuredPath || '—'}</code></dd>
              </div>
              <div className="managed-mod-path-detail">
                <dt>{t.managedModResolvedPath}</dt>
                <dd title={state.target?.resolvedPath}><code>{state.target?.resolvedPath || '—'}</code></dd>
              </div>
              <div>
                <dt>{t.projectBehaviorPacks}</dt>
                <dd>{state.project?.behaviorPackCount ?? '—'}</dd>
              </div>
              <div>
                <dt>{t.projectResourcePacks}</dt>
                <dd>{state.project?.resourcePackCount ?? '—'}</dd>
              </div>
              <div>
                <dt>{t.projectVersionTitle}</dt>
                <dd>{formatVersion(state.project?.version, t.projectVersionUnknown)}</dd>
              </div>
            </dl>
          </section>
        )}

        {issues.length > 0 && (
          <section
            className="managed-mod-warning-panel"
            role={issues.some((issue) => issue.error) ? 'alert' : 'status'}
            aria-live={issues.some((issue) => issue.error) ? 'assertive' : 'polite'}
            aria-labelledby="managed-mod-warnings-title"
          >
            <h2 id="managed-mod-warnings-title">{t.managedModTargetWarnings}</h2>
            <ul>
              {issues.map(({ text, error }, index) => (
                <li key={`${text}-${index}`} className={error ? 'error' : 'warning'}>
                  <span className={`codicon ${error ? 'codicon-error' : 'codicon-warning'}`} aria-hidden="true"></span>
                  <span>{text}</span>
                </li>
              ))}
            </ul>
          </section>
        )}

        {statusMessage && (
          <div
            ref={statusRef}
            className={`managed-mod-status${statusIsError ? ' error' : ''}`}
            role={statusIsError ? 'alert' : 'status'}
            aria-live={statusIsError ? 'assertive' : 'polite'}
            aria-atomic="true"
            tabIndex={-1}
          >
            <span
              className={`codicon ${state.busy ? 'codicon-loading' : statusIsError ? 'codicon-error' : 'codicon-info'}`}
              aria-hidden="true"
            ></span>
            <span>
              <strong>{statusMessage}</strong>
              {statusDetail && <small>{statusDetail}</small>}
              {documentsDirty && (state.unsavedDocumentPaths?.length ?? 0) > 0 && (
                <small>{state.unsavedDocumentPaths?.join(', ')}</small>
              )}
            </span>
          </div>
        )}

        <section
          className="managed-mod-section managed-mod-quick-changes"
          aria-labelledby="managed-mod-changes-title"
        >
          <div className="managed-mod-section-heading">
            <span className="codicon codicon-diff" aria-hidden="true"></span>
            <h2 id="managed-mod-changes-title">{t.managedModPreviewTitle}</h2>
          </div>
          <div className="managed-mod-action-grid">
            <article className="managed-mod-action-card">
              <div>
                <h3>{t.managedModVersionPreviewTitle}</h3>
              </div>
              <label className="sr-only" htmlFor="managed-mod-version-part">{t.projectVersionPart}</label>
              <div className="managed-mod-version-controls">
                <NumberSelect
                  id="managed-mod-version-part"
                  value={versionPart}
                  disabled={operationsDisabled}
                  title={operationsDisabledReason}
                  options={[
                    { value: 'patch', label: t.projectPatch },
                    { value: 'minor', label: t.projectMinor },
                    { value: 'major', label: t.projectMajor },
                  ]}
                  onChange={setVersionPart}
                />
                <button
                  ref={versionTriggerRef}
                  type="button"
                  className="btn-secondary"
                  disabled={operationsDisabled}
                  title={operationsDisabledReason}
                  onClick={generateVersionPreview}
                >
                  <span className="codicon codicon-diff" aria-hidden="true"></span>
                  {t.managedModGenerateVersionDiff}
                </button>
              </div>
            </article>

            <article className="managed-mod-action-card">
              <div>
                <h3>{t.managedModUuidPreviewTitle}</h3>
              </div>
              <button
                ref={uuidTriggerRef}
                type="button"
                className="btn-secondary"
                disabled={operationsDisabled}
                title={operationsDisabledReason}
                onClick={generateUuidPreview}
              >
                <span className="codicon codicon-symbol-key" aria-hidden="true"></span>
                {t.managedModGenerateUuidDiff}
              </button>
            </article>
          </div>
        </section>

        {state.preview && (
          <section className="managed-mod-preview" aria-labelledby="managed-mod-preview-title">
            <div className="managed-mod-preview-heading">
              <div>
                <span className="codicon codicon-git-pull-request" aria-hidden="true"></span>
                <h2 id="managed-mod-preview-title">
                  {state.preview.operation === 'bump-version'
                    ? t.managedModVersionPreview
                    : t.managedModUuidPreview}
                </h2>
              </div>
              <div className="managed-mod-preview-counts" aria-label={t.managedModPreviewFiles}>
                <span className="viewed">{state.preview.viewedCount} {t.managedModViewed}</span>
                <span className="unviewed">{state.preview.unviewedCount} {t.managedModUnviewed}</span>
              </div>
            </div>
            <div className="managed-mod-preview-files">
              {state.preview.files.map((file) => (
                <button
                  key={`${file.index}-${file.path}`}
                  type="button"
                  className={`managed-mod-preview-file ${file.viewed ? 'viewed' : 'unviewed'}`}
                  disabled={state.busy || staleDialogOpen || staleResolving}
                  onClick={() => openPreviewDiff(file)}
                  title={`${t.managedModOpenDiff}: ${file.path}`}
                  aria-label={`${t.managedModOpenDiff}: ${file.path}, ${file.viewed ? t.managedModViewed : t.managedModUnviewed}`}
                >
                  <span
                    className={`codicon ${file.viewed ? 'codicon-pass-filled' : 'codicon-circle-outline'}`}
                    aria-hidden="true"
                  ></span>
                  <code>{file.path}</code>
                  <span>{file.viewed ? t.managedModViewed : t.managedModUnviewed}</span>
                </button>
              ))}
            </div>
            <div className="managed-mod-preview-actions">
              <button
                type="button"
                className="btn-secondary"
                disabled={state.busy || staleResolving}
                onClick={cancelPreview}
              >
                {t.managedModCancelPreview}
              </button>
              <button
                type="button"
                className="btn-primary"
                disabled={Boolean(previewApprovalDisabledReason) || staleDialogOpen || staleResolving}
                title={previewApprovalDisabledReason}
                onClick={approvePreview}
              >
                <span className="codicon codicon-check-all" aria-hidden="true"></span>
                {previewIsStale ? t.managedModApproveAgain : t.managedModApproveAll}
              </button>
            </div>
          </section>
        )}

      </main>

      {staleDialogOpen && state.preview && (
        <div className="managed-mod-dialog-backdrop">
          <div
            className="managed-mod-dialog"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="managed-mod-stale-title"
            aria-describedby={`managed-mod-stale-description${previewApprovalDisabledReason ? ' managed-mod-stale-blocker' : ''}`}
            onKeyDown={(event) => trapDialogFocus(
              event,
              staleCancelRef.current,
              previewApprovalDisabledReason ? staleReviewRef.current : staleApproveRef.current,
            )}
          >
            <span className="codicon codicon-warning" aria-hidden="true"></span>
            <h2 id="managed-mod-stale-title">{t.managedModStaleTitle}</h2>
            <p id="managed-mod-stale-description">{t.managedModStaleDescription}</p>
            {previewApprovalDisabledReason && (
              <p id="managed-mod-stale-blocker" className="managed-mod-dialog-blocker" role="status">
                {previewApprovalDisabledReason}
              </p>
            )}
            <div className="managed-mod-dialog-actions">
              <button
                ref={staleCancelRef}
                type="button"
                className="btn-secondary"
                disabled={staleResolving || state.busy}
                onClick={cancelPreview}
              >
                {t.managedModCancelPreview}
              </button>
              <button
                ref={staleReviewRef}
                type="button"
                className="btn-secondary"
                disabled={staleResolving || state.busy}
                onClick={reviewStalePreview}
              >
                {t.managedModReviewNewPreview}
              </button>
              <button
                ref={staleApproveRef}
                type="button"
                className="btn-primary"
                disabled={staleResolving || Boolean(previewApprovalDisabledReason)}
                title={previewApprovalDisabledReason}
                onClick={approvePreview}
              >
                {t.managedModApproveAgain}
              </button>
            </div>
          </div>
        </div>
      )}

    </div>
  );
};
