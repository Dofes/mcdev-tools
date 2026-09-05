import React, { useEffect, useRef, useState } from 'react';
import { I18nText } from '../i18n';
import { useNestedDefaultValues } from '../hooks/useDefaultValues';
import {
  CustomSkin,
  McdevData,
  SkinPreviewErrorCode,
  SkinPreviewState,
  VanillaSkin,
  VanillaSkinCatalogErrorCode,
  VanillaSkinCatalogState,
} from '../types';
import { vscode } from '../vscode';

interface Props {
  t: I18nText;
  skinInfo: McdevData['skin_info'];
  catalog: VanillaSkinCatalogState;
  customSkins: CustomSkin[];
  customPreview: SkinPreviewState;
  onSkinInfoChange: (field: 'skin' | 'slim', value: string | boolean) => void;
  onSkinSelection: (skinPath: string, slim: boolean) => void;
  onAddCustomSkin: (skinPath: string) => void;
  onRemoveCustomSkin: (skinPath: string) => void;
  markInitialized?: (componentId: string) => void;
}

interface SkinInfoDefaults {
  slim: boolean;
  skin: string;
}

interface SkinChoice {
  key: string;
  kind: 'default' | 'vanilla' | 'netease4d' | 'custom' | 'legacy';
  label: string;
  detail: string;
  path: string;
  slim: boolean;
}

const DEFAULT_VALUES: SkinInfoDefaults = {
  slim: false,
  skin: '',
};

const normalizedTexture = (value: string): string => value
  .trim()
  .replace(/\\/g, '/')
  .replace(/^\.\//, '')
  .replace(/^\/+/, '')
  .toLocaleLowerCase();

const normalizedPath = (value: string): string => value
  .trim()
  .replace(/\\/g, '/')
  .replace(/\/+/g, '/')
  .toLocaleLowerCase();

const pathsEqual = (left: string, right: string): boolean => (
  normalizedPath(left) === normalizedPath(right)
);

const skinFileName = (skinPath: string): string => (
  skinPath.replace(/\\/g, '/').split('/').filter(Boolean).at(-1) || skinPath
);

export const legacyVanillaTexture = (
  skinPath: string,
  resolvedGameExecutablePath?: string,
): string | undefined => {
  if (
    !resolvedGameExecutablePath
    || !/^(?:[a-z]:[\\/]|\\\\)/i.test(skinPath.trim())
    || !/^(?:[a-z]:[\\/]|\\\\)/i.test(resolvedGameExecutablePath.trim())
  ) {
    return undefined;
  }

  const normalizedExecutablePath = resolvedGameExecutablePath
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/{2,}/g, '/');
  const executableMatch = normalizedExecutablePath.match(
    /^(.*)\/(\d+(?:\.\d+){2,})\/Minecraft\.Windows\.exe$/i,
  );
  if (!executableMatch) return undefined;

  const versionsDirectory = executableMatch[1];
  const normalizedSkinPath = skinPath
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/{2,}/g, '/');
  const versionsPrefix = `${versionsDirectory}/`;
  if (!normalizedSkinPath.toLowerCase().startsWith(versionsPrefix.toLowerCase())) {
    return undefined;
  }

  const relativeToVersionsDirectory = normalizedSkinPath.slice(versionsPrefix.length);
  const match = relativeToVersionsDirectory.match(
    /^\d+(?:\.\d+){2,}\/data\/skin_packs\/vanilla\/(.+)$/i,
  );
  return match?.[1].replace(/^\/+/, '') || undefined;
};

export const matchingLegacyVanillaSkin = (
  skinPath: string,
  skins: VanillaSkin[],
  resolvedGameExecutablePath?: string,
): VanillaSkin | undefined => {
  const texture = legacyVanillaTexture(skinPath, resolvedGameExecutablePath);
  if (!texture) return undefined;
  const expectedTexture = normalizedTexture(texture);
  return skins.find(skin => normalizedTexture(skin.texture) === expectedTexture);
};

const defaultSteveSkin = (skins: VanillaSkin[]): VanillaSkin | undefined => (
  skins.find(skin => (
    /(^|[^a-z])steve([^a-z]|$)/i.test(skin.id)
    || /(^|[^a-z])steve([^a-z]|$)/i.test(skin.name)
    || /(^|[^a-z])steve([^a-z]|$)/i.test(skin.texture)
  ))
);

const catalogErrorText = (t: I18nText, code?: VanillaSkinCatalogErrorCode): string => {
  switch (code) {
    case 'game_not_found': return t.skinCatalogGameNotFound;
    case 'catalog_not_found': return t.skinCatalogNotFound;
    case 'catalog_invalid': return t.skinCatalogInvalid;
    case 'no_skins': return t.skinCatalogEmpty;
    default: return t.skinCatalogInvalid;
  }
};

const previewErrorText = (t: I18nText, code?: SkinPreviewErrorCode): string => {
  switch (code) {
    case 'skin_not_found': return t.skinPreviewNotFound;
    case 'skin_not_png': return t.skinPreviewNotPng;
    case 'skin_too_large': return t.skinPreviewTooLarge;
    case 'skin_unreadable': return t.skinPreviewUnreadable;
    default: return t.skinPreviewUnreadable;
  }
};

export const SkinOptions: React.FC<Props> = ({
  t,
  skinInfo,
  catalog,
  customSkins,
  customPreview,
  onSkinInfoChange,
  onSkinSelection,
  onAddCustomSkin,
  onRemoveCustomSkin,
  markInitialized,
}) => {
  useNestedDefaultValues(
    skinInfo as any,
    DEFAULT_VALUES,
    (field, value) => {
      if (field === 'skin' || field === 'slim') {
        onSkinInfoChange(field, value);
      }
    },
    markInitialized ? () => markInitialized('SkinOptions') : undefined,
  );

  const pickerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const customPathInputRef = useRef<HTMLInputElement>(null);
  const [isOpen, setIsOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [customPathDraft, setCustomPathDraft] = useState('');

  const configuredPath = skinInfo?.skin ?? DEFAULT_VALUES.skin;
  const isEmptyDefault = configuredPath.trim() === '';
  const effectiveSlim = skinInfo?.slim ?? DEFAULT_VALUES.slim;
  const exactVanillaSkin = !isEmptyDefault
    ? catalog.skins.find(skin => pathsEqual(skin.path, configuredPath))
    : undefined;
  const exactCustomSkin = !isEmptyDefault
    ? customSkins.find(skin => pathsEqual(skin.path, configuredPath))
    : undefined;
  const selectedVanillaSkin = isEmptyDefault
    ? defaultSteveSkin(catalog.skins)
    : exactVanillaSkin;
  const usesVanillaModel = isEmptyDefault || Boolean(exactVanillaSkin);
  const legacyTexture = !isEmptyDefault
    ? legacyVanillaTexture(configuredPath, catalog.resolvedGameExecutablePath)
    : undefined;
  const unmatchedLegacy = Boolean(
    legacyTexture
    && !exactVanillaSkin
    && catalog.status === 'ready',
  );

  const defaultChoice: SkinChoice = {
    key: 'default:steve',
    kind: 'default',
    label: t.skinUseDefaultSteve,
    detail: `${t.skinSourceVanilla} · ${t.skinClassicModel}`,
    path: '',
    slim: false,
  };
  const vanillaChoices = catalog.skins
    .filter(skin => skin.kind === 'vanilla')
    .map<SkinChoice>(skin => ({
      key: `vanilla:${skin.id}`,
      kind: 'vanilla',
      label: skin.name,
      detail: skin.slim ? t.skinSlimModel : t.skinClassicModel,
      path: skin.path,
      slim: skin.slim,
    }));
  const netease4DChoices = catalog.skins
    .filter(skin => skin.kind === 'netease4d')
    .map<SkinChoice>(skin => ({
      key: `netease4d:${skin.id}`,
      kind: 'netease4d',
      label: skin.name,
      detail: t.skinNetease4DDetail,
      path: skin.path,
      slim: skin.slim,
    }));
  const customChoices = customSkins
    .filter(custom => !catalog.skins.some(vanilla => pathsEqual(vanilla.path, custom.path)))
    .map<SkinChoice>(skin => ({
      key: `custom:${normalizedPath(skin.path)}`,
      kind: 'custom',
      label: skinFileName(skin.path),
      detail: skin.path,
      path: skin.path,
      slim: skin.slim,
    }));
  if (
    !isEmptyDefault
    && !exactVanillaSkin
    && !customChoices.some(choice => pathsEqual(choice.path, configuredPath))
  ) {
    customChoices.push({
      key: `legacy:${normalizedPath(configuredPath)}`,
      kind: legacyTexture ? 'legacy' : 'custom',
      label: skinFileName(configuredPath),
      detail: configuredPath,
      path: configuredPath,
      slim: effectiveSlim,
    });
  }
  const choices = [
    defaultChoice,
    ...vanillaChoices,
    ...netease4DChoices,
    ...customChoices,
  ];

  const selectedChoice = isEmptyDefault
    ? defaultChoice
    : choices.find(choice => pathsEqual(choice.path, configuredPath)) ?? customChoices.at(-1);
  const displayedSlim = isEmptyDefault
    ? false
    : selectedVanillaSkin?.slim ?? exactCustomSkin?.slim ?? effectiveSlim;
  const previewUrl = selectedVanillaSkin?.previewUri || customPreview.previewUri;
  const previewLoading = usesVanillaModel
    ? catalog.status === 'loading' && !previewUrl
    : customPreview.status === 'loading';
  const previewError = !usesVanillaModel && customPreview.status === 'error'
    ? previewErrorText(t, customPreview.errorCode)
    : undefined;
  const sourceText = isEmptyDefault
    ? t.skinSourceDefault
    : exactVanillaSkin
      ? `${exactVanillaSkin.kind === 'netease4d'
        ? t.skinSourceNetease4D
        : t.skinSourceVanilla} · ${exactVanillaSkin.name}`
      : legacyTexture
        ? t.skinSourceLegacy
        : t.skinSourceCustom;
  const sourceKind = exactVanillaSkin?.kind === 'netease4d'
    ? 'netease4d'
    : isEmptyDefault || exactVanillaSkin
      ? 'vanilla'
      : legacyTexture
        ? 'legacy'
        : 'custom';

  useEffect(() => {
    const handlePointerDown = (event: MouseEvent) => {
      if (!pickerRef.current?.contains(event.target as Node)) {
        setIsOpen(false);
        setActiveIndex(-1);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    return () => document.removeEventListener('mousedown', handlePointerDown);
  }, []);

  const openPicker = () => {
    setIsOpen(true);
    setActiveIndex(Math.max(0, choices.findIndex(choice => choice.key === selectedChoice?.key)));
  };

  const selectChoice = (choice: SkinChoice) => {
    onSkinSelection(choice.path, choice.slim);
    setIsOpen(false);
    setActiveIndex(-1);
    inputRef.current?.focus();
  };

  const handlePickerKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape' && isOpen) {
      event.preventDefault();
      setIsOpen(false);
      setActiveIndex(-1);
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!isOpen) openPicker();
      const direction = event.key === 'ArrowDown' ? 1 : -1;
      setActiveIndex(current => {
        if (current < 0) return direction > 0 ? 0 : choices.length - 1;
        return (current + direction + choices.length) % choices.length;
      });
      return;
    }
    if (event.key === 'Enter' && isOpen && activeIndex >= 0) {
      event.preventDefault();
      const choice = choices[activeIndex];
      if (choice) selectChoice(choice);
    }
  };

  const addDraftCustomSkin = () => {
    const skinPath = customPathDraft.trim();
    if (!skinPath) {
      customPathInputRef.current?.focus();
      return;
    }
    onAddCustomSkin(skinPath);
    setCustomPathDraft('');
  };

  const renderChoice = (choice: SkinChoice, index: number) => {
    const selected = choice.key === selectedChoice?.key;
    const removable = (choice.kind === 'custom' || choice.kind === 'legacy')
      && customSkins.some(skin => pathsEqual(skin.path, choice.path));
    return (
      <div className="skin-picker-option-row" role="presentation" key={choice.key}>
        <button
          type="button"
          className={`game-path-option${selected ? ' selected' : ''}${activeIndex === index ? ' active' : ''}`}
          role="option"
          aria-selected={selected}
          onMouseEnter={() => setActiveIndex(index)}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => selectChoice(choice)}
          title={choice.path || choice.label}
        >
          <span
            className={`codicon ${selected
              ? 'codicon-check'
              : choice.kind === 'custom' || choice.kind === 'legacy'
                ? 'codicon-file-media'
                : 'codicon-person'}`}
            aria-hidden="true"
          ></span>
          <span className="game-path-option-content">
            <span className="game-path-option-heading">
              <span className="game-path-option-title">{choice.label}</span>
              <span className="game-path-latest-badge">
                {choice.kind === 'custom' || choice.kind === 'legacy'
                  ? t.skinSourceCustom
                  : choice.kind === 'netease4d'
                    ? t.skinSourceNetease4D
                    : t.skinSourceVanilla}
              </span>
            </span>
            <span className="game-path-option-path">{choice.detail}</span>
          </span>
        </button>
        {removable && (
          <button
            type="button"
            className="skin-picker-remove"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => onRemoveCustomSkin(choice.path)}
            title={t.skinRemoveCustom}
            aria-label={`${t.skinRemoveCustom}: ${choice.label}`}
          >
            <span className="codicon codicon-trash" aria-hidden="true"></span>
          </button>
        )}
      </div>
    );
  };

  return (
    <section className="section skin-options" aria-labelledby="skin-options-title">
      <div className="section-header-plain">
        <span className="section-title" id="skin-options-title">
          <span className="codicon codicon-person" aria-hidden="true"></span>
          {t.skinOptions}
        </span>
      </div>

      <div className="control-group">
        <label htmlFor="skin_picker">{t.skinSelect}</label>
        <div className="input-row">
          <div className={`game-path-picker skin-picker${isOpen ? ' open' : ''}`} ref={pickerRef}>
            <input
              ref={inputRef}
              type="text"
              id="skin_picker"
              role="combobox"
              aria-autocomplete="list"
              aria-expanded={isOpen}
              aria-controls="skin-picker-list"
              aria-busy={catalog.status === 'loading'}
              aria-describedby={catalog.status === 'error' ? 'skin-catalog-error' : undefined}
              value={selectedChoice?.label ?? t.skinVanillaSelectPlaceholder}
              readOnly
              onFocus={openPicker}
              onClick={openPicker}
              onKeyDown={handlePickerKeyDown}
              title={selectedChoice?.path || selectedChoice?.label}
            />
            <button
              type="button"
              className="game-path-toggle"
              onClick={() => {
                if (isOpen) {
                  setIsOpen(false);
                  setActiveIndex(-1);
                } else {
                  openPicker();
                  inputRef.current?.focus();
                }
              }}
              title={t.skinVanillaSelectPlaceholder}
              aria-label={t.skinVanillaSelectPlaceholder}
              aria-expanded={isOpen}
            >
              <span className="codicon codicon-chevron-down" aria-hidden="true"></span>
            </button>

            {isOpen && (
              <div id="skin-picker-list" className="game-path-menu skin-picker-menu" role="listbox">
                <div className="skin-picker-group-label">{t.skinVanillaCatalog}</div>
                {renderChoice(defaultChoice, 0)}
                {catalog.status === 'loading' ? (
                  <div className="game-path-menu-state" aria-live="polite">
                    <span className="codicon codicon-loading codicon-modifier-spin" aria-hidden="true"></span>
                    <span>{t.skinCatalogLoading}</span>
                  </div>
                ) : vanillaChoices.map((choice, index) => renderChoice(choice, index + 1))}

                {netease4DChoices.length > 0 && (
                  <>
                    <div className="skin-picker-group-label netease4d">
                      {t.skinNetease4DCatalog}
                    </div>
                    {netease4DChoices.map((choice, index) => (
                      renderChoice(choice, vanillaChoices.length + index + 1)
                    ))}
                  </>
                )}

                <div className="skin-picker-group-label custom">{t.skinCustomReference}</div>
                {customChoices.length === 0 ? (
                  <div className="game-path-menu-state skin-picker-empty">
                    <span className="codicon codicon-file-media" aria-hidden="true"></span>
                    <span>{t.skinNoCustomSkins}</span>
                  </div>
                ) : customChoices.map((choice, index) => (
                  renderChoice(
                    choice,
                    vanillaChoices.length + netease4DChoices.length + index + 1,
                  )
                ))}
              </div>
            )}
          </div>
        </div>
        {catalog.status === 'error' && (
          <div id="skin-catalog-error" className="skin-catalog-error" role="alert">
            <span className="codicon codicon-warning" aria-hidden="true"></span>
            <span>{catalogErrorText(t, catalog.errorCode)}</span>
          </div>
        )}
      </div>

      <div className="control-group">
        <label htmlFor="skin_custom_path">{t.skinAddCustom}</label>
        <div className="input-row">
          <input
            ref={customPathInputRef}
            type="text"
            id="skin_custom_path"
            value={customPathDraft}
            onChange={(event) => setCustomPathDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                addDraftCustomSkin();
              }
            }}
            placeholder={t.skinCustomPathPlaceholder}
          />
          <button
            type="button"
            className="btn-icon"
            onClick={addDraftCustomSkin}
            title={t.skinAddCustomAction}
            aria-label={t.skinAddCustomAction}
          >
            <span className="codicon codicon-add" aria-hidden="true"></span>
          </button>
          <button
            type="button"
            className="btn-icon browse"
            onClick={() => vscode.postMessage({ type: 'browseSkin' })}
            title={t.browseSkin}
            aria-label={t.browseSkin}
          >
            <span className="codicon codicon-file-media" aria-hidden="true"></span>
          </button>
        </div>
      </div>

      {!usesVanillaModel && (
        <div className="checkbox-group skin-model-control">
          <input
            type="checkbox"
            id="skin_slim"
            checked={displayedSlim}
            onChange={(event) => onSkinInfoChange('slim', event.target.checked)}
          />
          <label htmlFor="skin_slim">{t.skinSlim}</label>
        </div>
      )}

      {unmatchedLegacy && (
        <div className="skin-warning" role="alert">
          <span className="codicon codicon-warning" aria-hidden="true"></span>
          <span>{t.skinLegacyUnmatched}</span>
        </div>
      )}

      <div className="skin-preview-card">
        <div className="skin-preview-heading">
          <span>{t.currentSkin}</span>
          <span className={`skin-source-badge ${sourceKind}`}>
            <span className="sr-only">{t.skinSource}: </span>
            {sourceText}
          </span>
        </div>
        {previewError && (
          <div className="skin-preview-error" role="alert">
            <span className="codicon codicon-error" aria-hidden="true"></span>
            <span>{previewError}</span>
          </div>
        )}
        <div
          className="skin-preview-container"
          aria-busy={previewLoading}
          aria-live="polite"
        >
          {previewLoading ? (
            <div className="skin-preview-placeholder" role="status">
              <span className="codicon codicon-loading codicon-modifier-spin" aria-hidden="true"></span>
              <span>{t.skinPreviewLoading}</span>
            </div>
          ) : previewUrl ? (
            <img
              className="skin-preview"
              src={previewUrl}
              alt={`${t.skinPreviewAlt}: ${selectedVanillaSkin?.name ?? selectedChoice?.label ?? sourceText}`}
            />
          ) : (
            <div className="skin-preview-placeholder" role="img" aria-label={t.skinPreviewEmpty}>
              <span className="codicon codicon-person" aria-hidden="true"></span>
              <span>{t.skinPreviewEmpty}</span>
            </div>
          )}
        </div>
      </div>
    </section>
  );
};
