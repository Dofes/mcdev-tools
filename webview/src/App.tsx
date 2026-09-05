import { useState, useEffect, useCallback, useRef } from 'react';
import { vscode } from './vscode';
import { i18n } from './i18n';
import {
  CustomSkin,
  ModDir,
  McdevData,
  SkinPreviewErrorCode,
  SkinPreviewState,
  VanillaSkin,
  VanillaSkinCatalogErrorCode,
  VanillaSkinCatalogState,
} from './types';
import { ModDirectories } from './components/ModDirectories';
import { ManagedMod } from './components/ManagedMod';
import { WorldSettings } from './components/WorldSettings';
import { GameOptions } from './components/GameOptions';
import { UserSettings } from './components/UserSettings';
import { WindowStyle } from './components/WindowStyle';
import { matchingLegacyVanillaSkin, SkinOptions } from './components/SkinOptions';
import { DebugKeybindings } from './components/DebugKeybindings';
import { LauncherSettings } from './components/LauncherSettings';
import { McpServerConfig } from './components/McpServerConfig';
import { AssistantMcpLink } from './components/AssistantMcpLink';
import './App.css';

const VANILLA_CATALOG_DEBOUNCE_MS = 300;
const CUSTOM_PREVIEW_DEBOUNCE_MS = 180;
const MAX_CUSTOM_SKINS = 64;

const isVanillaCatalogErrorCode = (value: unknown): value is VanillaSkinCatalogErrorCode => (
  value === 'game_not_found'
  || value === 'catalog_not_found'
  || value === 'catalog_invalid'
  || value === 'no_skins'
);

const isSkinPreviewErrorCode = (value: unknown): value is SkinPreviewErrorCode => (
  value === 'skin_not_found'
  || value === 'skin_not_png'
  || value === 'skin_too_large'
  || value === 'skin_unreadable'
);

const normalizedSkinPath = (value: string): string => value
  .trim()
  .replace(/\\/g, '/')
  .replace(/\/+/g, '/')
  .toLocaleLowerCase();

const skinPathsEqual = (left: string, right: string): boolean => (
  normalizedSkinPath(left) === normalizedSkinPath(right)
);

const parseVanillaSkins = (value: unknown): VanillaSkin[] => {
  if (!Array.isArray(value)) return [];
  const skins: VanillaSkin[] = [];
  for (const candidate of value) {
    if (!candidate || typeof candidate !== 'object') continue;
    const skin = candidate as Partial<VanillaSkin>;
    if (!(typeof skin.id === 'string'
      && typeof skin.name === 'string'
      && typeof skin.texture === 'string'
      && typeof skin.path === 'string'
      && typeof skin.slim === 'boolean'
      && typeof skin.previewUri === 'string')) {
      continue;
    }
    skins.push({
      id: skin.id,
      name: skin.name,
      texture: skin.texture,
      path: skin.path,
      slim: skin.slim,
      previewUri: skin.previewUri,
      kind: skin.kind === 'netease4d' ? 'netease4d' : 'vanilla',
    });
  }
  return skins;
};

const parseCustomSkins = (value: unknown): CustomSkin[] => {
  if (!Array.isArray(value)) return [];
  const skins: CustomSkin[] = [];
  const seenPaths = new Set<string>();
  for (const candidate of value) {
    if (skins.length >= MAX_CUSTOM_SKINS) break;
    if (!candidate || typeof candidate !== 'object') continue;
    const skin = candidate as Partial<CustomSkin>;
    if (typeof skin.path !== 'string' || typeof skin.slim !== 'boolean') continue;
    const skinPath = skin.path.trim();
    const comparisonPath = normalizedSkinPath(skinPath);
    if (!skinPath || seenPaths.has(comparisonPath)) continue;
    seenPaths.add(comparisonPath);
    skins.push({ path: skinPath, slim: skin.slim });
  }
  return skins;
};

const withCustomSkin = (skins: CustomSkin[], skin: CustomSkin): CustomSkin[] => {
  const existingIndex = skins.findIndex(candidate => skinPathsEqual(candidate.path, skin.path));
  if (existingIndex >= 0) {
    return skins.map((candidate, index) => index === existingIndex ? skin : candidate);
  }
  return skins.length < MAX_CUSTOM_SKINS ? [...skins, skin] : skins;
};

function App() {
  const [lang, setLang] = useState<string>('en');
  const t = i18n[lang] || i18n.en;
  const [data, setData] = useState<McdevData>({});
  const [modDirs, setModDirs] = useState<ModDir[]>([{ path: './', hot_reload: true, enabled: true }]);
  const [hasChanges, setHasChanges] = useState(false);
  const [savePending, setSavePending] = useState(false);
  const [debugExpanded, setDebugExpanded] = useState(false);
  const [activeKeyListener, setActiveKeyListener] = useState<string | null>(null);
  const [needsAutoSave, setNeedsAutoSave] = useState(false);
  const [configurationLoaded, setConfigurationLoaded] = useState(false);
  const [configurationRevision, setConfigurationRevision] = useState(0);
  const [vanillaSkinCatalog, setVanillaSkinCatalog] = useState<VanillaSkinCatalogState>({
    status: 'idle',
    skins: [],
  });
  const [customSkins, setCustomSkins] = useState<CustomSkin[]>([]);
  const [customSkinPreview, setCustomSkinPreview] = useState<SkinPreviewState>({ status: 'idle' });
  const [gameExecutableDiscoverySupported, setGameExecutableDiscoverySupported] = useState(false);
  const [gameExecutableDiscoveryLoaded, setGameExecutableDiscoveryLoaded] = useState(false);
  const [gameExecutablePaths, setGameExecutablePaths] = useState<string[]>([]);
  const [managedModIndex, setManagedModIndex] = useState<number | null>(null);
  const [managedModStatePayload, setManagedModStatePayload] = useState<unknown>(undefined);
  const [manageReturnFocusIndex, setManageReturnFocusIndex] = useState<number | null>(null);
  
  const initializedComponentsRef = useRef<Set<string>>(new Set());
  const initTimerRef = useRef<NodeJS.Timeout | null>(null);
  const leavingManagedModRef = useRef(false);
  const skinRequestSequenceRef = useRef(0);
  const latestVanillaCatalogRequestIdRef = useRef<string>();
  const latestSkinPreviewRequestIdRef = useRef<string>();
  const customSkinsRef = useRef<CustomSkin[]>([]);
  const localEditRevisionRef = useRef(0);
  const configurationLoadedRef = useRef(false);
  const configurationDirtyRef = useRef(false);
  const lastConfigMessageRevisionRef = useRef(-1);
  const saveRequestSequenceRef = useRef(0);
  const pendingSaveRef = useRef<{ requestId: string; editRevision: number }>();

  const markChanged = useCallback(() => {
    localEditRevisionRef.current += 1;
    configurationDirtyRef.current = true;
    setHasChanges(true);
  }, []);

  const nextSkinRequestId = useCallback((kind: 'catalog' | 'preview'): string => {
    skinRequestSequenceRef.current += 1;
    return `${kind}-${skinRequestSequenceRef.current}`;
  }, []);

  const commitCustomSkins = useCallback((skins: CustomSkin[]) => {
    customSkinsRef.current = skins;
    setCustomSkins(skins);
    vscode.postMessage({ type: 'setCustomSkins', skins });
  }, []);

  const selectCustomSkin = useCallback((
    skin: CustomSkin,
    preview?: SkinPreviewState,
  ) => {
    latestSkinPreviewRequestIdRef.current = undefined;
    setData(prev => ({
      ...prev,
      skin_info: {
        ...prev.skin_info,
        skin: skin.path,
        slim: skin.slim,
      },
    }));
    if (preview) {
      setCustomSkinPreview(preview);
    }
    markChanged();
  }, [markChanged]);

  const addCustomSkin = useCallback((
    skinPath: string,
    previewUri?: string,
    previewErrorCode?: unknown,
  ) => {
    const trimmedPath = skinPath.trim();
    if (!trimmedPath) return;
    const existing = customSkinsRef.current.find(candidate => (
      skinPathsEqual(candidate.path, trimmedPath)
    ));
    const skin = existing ?? { path: trimmedPath, slim: false };
    const nextSkins = withCustomSkin(customSkinsRef.current, skin);
    commitCustomSkins(nextSkins);
    selectCustomSkin(
      skin,
      isSkinPreviewErrorCode(previewErrorCode)
        ? { status: 'error', errorCode: previewErrorCode }
        : previewUri
          ? { status: 'ready', previewUri }
          : { status: 'loading' },
    );
  }, [commitCustomSkins, selectCustomSkin]);

  // Handle messages from extension
  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      const msg = event.data;
      switch (msg.type) {
        case 'init': {
          if (Number.isSafeInteger(msg.configRevision)) {
            if (msg.configRevision <= lastConfigMessageRevisionRef.current) {
              break;
            }
            lastConfigMessageRevisionRef.current = msg.configRevision;
          }
          if (configurationLoadedRef.current && configurationDirtyRef.current) {
            break;
          }

          latestVanillaCatalogRequestIdRef.current = undefined;
          latestSkinPreviewRequestIdRef.current = undefined;
          setVanillaSkinCatalog({ status: 'idle', skins: [] });
          const parsedCustomSkins = parseCustomSkins(msg.customSkins);
          customSkinsRef.current = parsedCustomSkins;
          setCustomSkins(parsedCustomSkins);
          setConfigurationRevision(current => current + 1);
          // 设置语言
          if (msg.language) {
            setLang(msg.language.startsWith('zh') ? 'zh' : 'en');
          }
          const parsedData = JSON.parse(msg.content || '{}');
          if (typeof msg.gameExecutableDiscoverySupported === 'boolean') {
            const discoverySupported = msg.gameExecutableDiscoverySupported;
            setGameExecutableDiscoverySupported(discoverySupported);
            if (!discoverySupported) {
              setGameExecutableDiscoveryLoaded(false);
              setGameExecutablePaths([]);
            }
          }
          
          if (msg.needsInitialSave) {
            setNeedsAutoSave(true);
            setCustomSkinPreview({ status: 'idle' });
          } else {
            loadData(parsedData, msg.skinPreviewUri, msg.skinPreviewErrorCode);
          }

          setConfigurationLoaded(true);
          configurationLoadedRef.current = true;
          configurationDirtyRef.current = false;
          setHasChanges(false);
          setSavePending(false);
          break;
        }
        case 'saved': {
          const pendingSave = pendingSaveRef.current;
          if (!pendingSave || msg.requestId !== pendingSave.requestId) {
            break;
          }
          pendingSaveRef.current = undefined;
          setSavePending(false);
          if (localEditRevisionRef.current === pendingSave.editRevision) {
            configurationDirtyRef.current = false;
            setHasChanges(false);
          }
          break;
        }
        case 'saveFailed': {
          const pendingSave = pendingSaveRef.current;
          if (!pendingSave || msg.requestId !== pendingSave.requestId) {
            break;
          }
          pendingSaveRef.current = undefined;
          setSavePending(false);
          break;
        }
        case 'folderSelected':
          handleFolderSelected(msg.index, msg.path);
          break;
        case 'skinSelected': {
          if (typeof msg.path !== 'string') break;
          addCustomSkin(
            msg.path,
            typeof msg.previewUri === 'string' ? msg.previewUri : undefined,
            msg.errorCode,
          );
          break;
        }
        case 'skinPreview': {
          if (
            typeof msg.requestId !== 'string'
            || msg.requestId !== latestSkinPreviewRequestIdRef.current
          ) {
            break;
          }
          if (isSkinPreviewErrorCode(msg.errorCode)) {
            setCustomSkinPreview({ status: 'error', errorCode: msg.errorCode });
          } else if (typeof msg.previewUri === 'string' && msg.previewUri) {
            setCustomSkinPreview({ status: 'ready', previewUri: msg.previewUri });
          } else {
            setCustomSkinPreview({ status: 'error', errorCode: 'skin_unreadable' });
          }
          break;
        }
        case 'vanillaSkins': {
          if (
            typeof msg.requestId !== 'string'
            || msg.requestId !== latestVanillaCatalogRequestIdRef.current
          ) {
            break;
          }

          const skins = parseVanillaSkins(msg.skins);
          const resolvedGameExecutablePath = typeof msg.resolvedGameExecutablePath === 'string'
            ? msg.resolvedGameExecutablePath
            : undefined;
          if (isVanillaCatalogErrorCode(msg.errorCode)) {
            setVanillaSkinCatalog({
              status: 'error',
              skins: [],
              resolvedGameExecutablePath,
              errorCode: msg.errorCode,
            });
          } else if (skins.length === 0) {
            setVanillaSkinCatalog({
              status: 'error',
              skins: [],
              resolvedGameExecutablePath,
              errorCode: 'no_skins',
            });
          } else {
            setVanillaSkinCatalog({
              status: 'ready',
              skins,
              resolvedGameExecutablePath,
            });
          }
          break;
        }
        case 'gameExecutableSelected':
          latestVanillaCatalogRequestIdRef.current = undefined;
          setData(prev => ({
            ...prev,
            game_executable_path: msg.path
          }));
          markChanged();
          break;
        case 'gameExecutablePaths':
          setGameExecutablePaths(Array.isArray(msg.paths)
            ? msg.paths.filter((value: unknown): value is string => typeof value === 'string')
            : []);
          setGameExecutableDiscoveryLoaded(true);
          break;
        case 'managedModState':
          const managedState = msg.state ?? msg;
          setManagedModStatePayload(managedState);
          if (
            managedState && typeof managedState === 'object' &&
            typeof managedState.managedIndex === 'number' &&
            !leavingManagedModRef.current
          ) {
            setManagedModIndex((current) => current ?? managedState.managedIndex);
          } else if (managedState?.status === 'idle') {
            leavingManagedModRef.current = false;
          }
          break;
      }
    };

    window.addEventListener('message', handleMessage);
    vscode.postMessage({ type: 'ready' });

    return () => window.removeEventListener('message', handleMessage);
  }, []);

  const loadData = (
    newData: McdevData,
    skinPreviewUri?: string,
    skinPreviewErrorCode?: unknown,
  ) => {
    setData(newData);
    const dirs = parseModDirs(newData.included_mod_dirs);
    setModDirs(dirs);
    setCustomSkinPreview(
      isSkinPreviewErrorCode(skinPreviewErrorCode)
        ? { status: 'error', errorCode: skinPreviewErrorCode }
        : skinPreviewUri
          ? { status: 'ready', previewUri: skinPreviewUri }
          : { status: 'idle' },
    );
  };

  const parseModDirs = (dirs?: (string | ModDir)[]): ModDir[] => {
    if (!dirs || !Array.isArray(dirs)) return [{ path: './', hot_reload: true, enabled: true }];
    return dirs.map(item => {
      if (typeof item === 'string') return { path: item, hot_reload: true, enabled: true };
      if (item && typeof item === 'object') return { path: item.path || './', hot_reload: item.hot_reload !== false, enabled: item.enabled !== false };
      return { path: './', hot_reload: true, enabled: true };
    });
  };

  useEffect(() => {
    if (
      !configurationLoaded
      || (data.skin_info?.skin ?? '').trim() !== ''
      || data.skin_info?.slim !== true
    ) {
      return;
    }

    setData(prev => {
      if ((prev.skin_info?.skin ?? '').trim() !== '' || prev.skin_info?.slim !== true) {
        return prev;
      }
      return {
        ...prev,
        skin_info: {
          ...prev.skin_info,
          skin: prev.skin_info?.skin ?? '',
          slim: false,
        },
      };
    });
    markChanged();
  }, [configurationLoaded, data.skin_info?.skin, data.skin_info?.slim, markChanged]);

  useEffect(() => {
    if (!configurationLoaded) return;

    const requestId = nextSkinRequestId('catalog');
    latestVanillaCatalogRequestIdRef.current = requestId;
    setVanillaSkinCatalog({ status: 'loading', skins: [] });
    const timer = window.setTimeout(() => {
      vscode.postMessage({
        type: 'getVanillaSkins',
        requestId,
        gameExecutablePath: data.game_executable_path?.trim() ?? '',
      });
    }, VANILLA_CATALOG_DEBOUNCE_MS);

    return () => window.clearTimeout(timer);
  }, [configurationLoaded, configurationRevision, data.game_executable_path, nextSkinRequestId]);

  useEffect(() => {
    if (!configurationLoaded) return;

    const skinPath = data.skin_info?.skin ?? '';
    const isEmptyDefault = skinPath.trim() === '';
    const isExactVanilla = vanillaSkinCatalog.skins.some(skin => skinPathsEqual(skin.path, skinPath));
    if (isEmptyDefault || isExactVanilla) {
      latestSkinPreviewRequestIdRef.current = undefined;
      setCustomSkinPreview({ status: 'idle' });
      return;
    }

    const requestId = nextSkinRequestId('preview');
    latestSkinPreviewRequestIdRef.current = requestId;
    setCustomSkinPreview({ status: 'loading' });
    const timer = window.setTimeout(() => {
      vscode.postMessage({
        type: 'updateSkinPreview',
        requestId,
        path: skinPath,
      });
    }, CUSTOM_PREVIEW_DEBOUNCE_MS);

    return () => window.clearTimeout(timer);
  }, [
    configurationLoaded,
    data.skin_info?.skin,
    nextSkinRequestId,
    vanillaSkinCatalog.skins,
  ]);

  useEffect(() => {
    if (vanillaSkinCatalog.status !== 'ready') return;

    const configuredPath = data.skin_info?.skin ?? '';
    if (configuredPath.trim() === '') return;

    const exactSkin = vanillaSkinCatalog.skins.find(skin => (
      skinPathsEqual(skin.path, configuredPath)
    ));
    if (exactSkin) {
      if (configuredPath === exactSkin.path && data.skin_info?.slim === exactSkin.slim) {
        return;
      }
      setData(prev => {
        const currentPath = prev.skin_info?.skin ?? '';
        if (!skinPathsEqual(currentPath, configuredPath)) return prev;
        return {
          ...prev,
          skin_info: {
            ...prev.skin_info,
            skin: exactSkin.path,
            slim: exactSkin.slim,
          },
        };
      });
      markChanged();
      return;
    }

    const migratedSkin = matchingLegacyVanillaSkin(
      configuredPath,
      vanillaSkinCatalog.skins,
      vanillaSkinCatalog.resolvedGameExecutablePath,
    );
    if (!migratedSkin) return;

    setData(prev => {
      if ((prev.skin_info?.skin ?? '') !== configuredPath) return prev;
      return {
        ...prev,
        skin_info: {
          ...prev.skin_info,
          skin: migratedSkin.path,
          slim: migratedSkin.slim,
        },
      };
    });
    markChanged();
  }, [data.skin_info?.skin, data.skin_info?.slim, markChanged, vanillaSkinCatalog]);

  useEffect(() => {
    if (
      vanillaSkinCatalog.status === 'idle'
      || vanillaSkinCatalog.status === 'loading'
    ) {
      return;
    }

    const configuredPath = (data.skin_info?.skin ?? '').trim();
    if (!configuredPath) return;
    if (vanillaSkinCatalog.skins.some(skin => skinPathsEqual(skin.path, configuredPath))) {
      return;
    }
    if (
      vanillaSkinCatalog.status === 'ready'
      && matchingLegacyVanillaSkin(
        configuredPath,
        vanillaSkinCatalog.skins,
        vanillaSkinCatalog.resolvedGameExecutablePath,
      )
    ) {
      return;
    }

    const slim = data.skin_info?.slim === true;
    const existing = customSkinsRef.current.find(skin => (
      skinPathsEqual(skin.path, configuredPath)
    ));
    if (existing?.slim === slim) return;
    commitCustomSkins(withCustomSkin(customSkinsRef.current, {
      path: existing?.path ?? configuredPath,
      slim,
    }));
  }, [
    commitCustomSkins,
    data.skin_info?.skin,
    data.skin_info?.slim,
    vanillaSkinCatalog,
  ]);

  const collectData = useCallback((): McdevData => {
    const allDefault = modDirs.every(d => d.hot_reload && d.enabled);
    const includedModDirs = allDefault
      ? modDirs.map(d => d.path)
      : modDirs.map(d => {
          const obj: any = { path: d.path };
          if (!d.hot_reload) obj.hot_reload = false;
          if (!d.enabled) obj.enabled = false;
          return Object.keys(obj).length === 1 ? d.path : obj;
        });

    return {
      ...data,
      included_mod_dirs: includedModDirs,
      mcdev_tools: {
        ...data.mcdev_tools,
        game_debugger: {
          ...data.mcdev_tools?.game_debugger,
          enabled: data.mcdev_tools?.game_debugger?.enabled === true,
        },
      },
    };
  }, [data, modDirs]);

  const requestSave = useCallback((saveData: McdevData) => {
    saveRequestSequenceRef.current += 1;
    const requestId = `save-${saveRequestSequenceRef.current}`;
    pendingSaveRef.current = {
      requestId,
      editRevision: localEditRevisionRef.current,
    };
    setSavePending(true);
    vscode.postMessage({
      type: 'save',
      requestId,
      content: JSON.stringify(saveData, null, 4),
    });
  }, [addCustomSkin]);

  const performAutoSave = useCallback(() => {
    const saveData = collectData();
    requestSave(saveData);
    setNeedsAutoSave(false);
    initializedComponentsRef.current.clear();
  }, [collectData, requestSave]);

  const markInitialized = useCallback((componentId: string) => {
    initializedComponentsRef.current.add(componentId);
    
    if (needsAutoSave) {
      if (initTimerRef.current) {
        clearTimeout(initTimerRef.current);
      }
      
      initTimerRef.current = setTimeout(() => {
        performAutoSave();
      }, 100);
    }
  }, [needsAutoSave, performAutoSave]);

  const handleSave = useCallback(() => {
    const saveData = collectData();
    requestSave(saveData);
  }, [collectData, requestSave]);

  const handleFolderSelected = (index: number, path: string) => {
    if (index === -1) {
      setModDirs(prev => [...prev, { path, hot_reload: true, enabled: true }]);
    } else if (index >= 0) {
      setModDirs(prev => {
        if (index < prev.length) {
          const newDirs = [...prev];
          newDirs[index].path = path;
          return newDirs;
        }
        return prev;
      });
    }
    markChanged();
  };

  const handleKeyCapture = useCallback((key: string, keyCode: string) => {
    setData(prev => ({
      ...prev,
      debug_options: {
        ...prev.debug_options,
        [key]: keyCode,
      },
    }));
    setActiveKeyListener(null);
    markChanged();
  }, [markChanged]);

  useEffect(() => {
    if (!needsAutoSave || initializedComponentsRef.current.size === 0) {
      return;
    }

    initTimerRef.current = setTimeout(() => {
      performAutoSave();
    }, 100);
    
    return () => {
      if (initTimerRef.current) {
        clearTimeout(initTimerRef.current);
      }
    };
  }, [needsAutoSave, performAutoSave]);

  // Global keyboard shortcuts
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 's') {
        e.preventDefault();
        if (hasChanges) {
          handleSave();
        }
        return;
      }

      if (activeKeyListener) {
        e.preventDefault();
        if (e.keyCode === 27) { // ESC
          setActiveKeyListener(null);
          return;
        }
        handleKeyCapture(activeKeyListener, String(e.keyCode));
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [activeKeyListener, hasChanges, handleSave, handleKeyCapture]);

  const getKeyName = (code?: string): string => {
    if (!code) return '';
    const num = parseInt(code);
    const map: Record<number, string> = {
      8: 'Backspace', 9: 'Tab', 13: 'Enter', 16: 'Shift', 17: 'Ctrl', 18: 'Alt', 27: 'Esc', 32: 'Space',
      37: 'Left', 38: 'Up', 39: 'Right', 40: 'Down', 46: 'Del',
      112: 'F1', 113: 'F2', 114: 'F3', 115: 'F4', 116: 'F5', 117: 'F6', 118: 'F7', 119: 'F8', 120: 'F9', 121: 'F10', 122: 'F11', 123: 'F12'
    };
    if (map[num]) return map[num];
    if (num >= 65 && num <= 90) return String.fromCharCode(num);
    if (num >= 48 && num <= 57) return String.fromCharCode(num);
    return 'Key' + num;
  };

  const handleDataChange = (field: string, value: any) => {
    setData(prev => ({ ...prev, [field]: value }));
    markChanged();
  };

  const handleWindowStyleChange = (field: string, value: any) => {
    setData(prev => ({
      ...prev,
      window_style: {
        ...prev.window_style,
        [field]: value,
      },
    }));
    markChanged();
  };

  const handleSkinInfoChange = (field: 'skin' | 'slim', value: string | boolean) => {
    if (field === 'skin') {
      latestSkinPreviewRequestIdRef.current = undefined;
    }
    setData(prev => {
      const currentSkin = prev.skin_info?.skin ?? '';
      const currentSlim = prev.skin_info?.slim ?? false;
      if (field === 'skin') {
        const nextSkin = typeof value === 'string' ? value : String(value);
        return {
          ...prev,
          skin_info: {
            ...prev.skin_info,
            skin: nextSkin,
            slim: nextSkin.trim() === '' ? false : currentSlim,
          },
        };
      }
      return {
        ...prev,
        skin_info: {
          ...prev.skin_info,
          skin: currentSkin,
          slim: Boolean(value),
        },
      };
    });
    if (field === 'slim') {
      const configuredPath = data.skin_info?.skin ?? '';
      const existing = customSkinsRef.current.find(skin => (
        skinPathsEqual(skin.path, configuredPath)
      ));
      if (existing) {
        commitCustomSkins(withCustomSkin(customSkinsRef.current, {
          ...existing,
          slim: Boolean(value),
        }));
      }
    }
    markChanged();
  };

  const handleSkinSelection = (skinPath: string, slim: boolean) => {
    latestSkinPreviewRequestIdRef.current = undefined;
    setData(prev => ({
      ...prev,
      skin_info: {
        ...prev.skin_info,
        skin: skinPath,
        slim: skinPath.trim() === '' ? false : slim,
      },
    }));
    const customSkin = customSkinsRef.current.find(skin => (
      skinPathsEqual(skin.path, skinPath)
    ));
    setCustomSkinPreview(customSkin ? { status: 'loading' } : { status: 'idle' });
    markChanged();
  };

  const handleRemoveCustomSkin = (skinPath: string) => {
    const nextSkins = customSkinsRef.current.filter(skin => (
      !skinPathsEqual(skin.path, skinPath)
    ));
    commitCustomSkins(nextSkins);
    if (skinPathsEqual(data.skin_info?.skin ?? '', skinPath)) {
      handleSkinSelection('', false);
    }
  };

  const handleExperimentChange = (field: string, checked: boolean) => {
    setData(prev => ({
      ...prev,
      experiment_options: {
        ...prev.experiment_options,
        [field]: checked,
      },
    }));
    markChanged();
  };

  const handleDebugOptionChange = (field: string, value: any) => {
    setData(prev => ({
      ...prev,
      debug_options: {
        ...prev.debug_options,
        [field]: value,
      },
    }));
    markChanged();
  };

  const handleMcpServerConfigChange = (field: string, value: any) => {
    setData(prev => ({
      ...prev,
      mcp_server_config: {
        ...prev.mcp_server_config,
        [field]: value,
      },
    }));
    markChanged();
  };

  const configurationUnsaved = hasChanges || needsAutoSave || savePending;

  useEffect(() => {
    vscode.postMessage({ type: 'projectConfigDirty', dirty: configurationUnsaved });
  }, [configurationUnsaved]);

  const handleManageMod = useCallback((index: number) => {
    if (configurationUnsaved) return;
    leavingManagedModRef.current = false;
    setManageReturnFocusIndex(null);
    setManagedModStatePayload(undefined);
    setManagedModIndex(index);
    vscode.postMessage({ type: 'manageMod', index });
  }, [configurationUnsaved]);

  const handleLeaveModManagement = useCallback(() => {
    const returnIndex = managedModIndex;
    leavingManagedModRef.current = true;
    setManagedModIndex(null);
    setManagedModStatePayload(undefined);
    setManageReturnFocusIndex(returnIndex);
    vscode.postMessage({ type: 'leaveModManagement' });
  }, [managedModIndex]);

  return (
    <div className="container">
      {managedModIndex !== null ? (
        <ManagedMod
          t={t}
          managedIndex={managedModIndex}
          statePayload={managedModStatePayload}
          hasChanges={configurationUnsaved}
          onBack={handleLeaveModManagement}
        />
      ) : (
      <>
      {/* Toolbar */}
      <div className="toolbar">
        <button 
          type="button"
          className="btn-primary btn-run" 
          onClick={() => vscode.postMessage({ type: 'runGame' })}
          title={t.runGameTooltip}
        >
          <span className="codicon codicon-play"></span>
          {t.runGame}
        </button>
        <button 
          type="button"
          className="btn-primary btn-debug" 
          onClick={() => vscode.postMessage({ type: 'startDebug' })}
          title={t.startDebugTooltip}
        >
          <span className="codicon codicon-debug-alt"></span>
        </button>
      </div>

      {/* Mod Directories */}
      <ModDirectories
        t={t}
        modDirs={modDirs}
        setModDirs={setModDirs}
        setHasChanges={(changed) => {
          if (changed) markChanged();
        }}
        hasChanges={configurationUnsaved}
        onManageMod={handleManageMod}
        focusManageIndex={manageReturnFocusIndex}
        onManageFocusReturned={() => setManageReturnFocusIndex(null)}
      />

      {/* World Settings */}
      <WorldSettings
        t={t}
        data={data}
        onDataChange={handleDataChange}
        onExperimentChange={handleExperimentChange}
        markInitialized={markInitialized}
      />

      {/* Game Options */}
      <GameOptions
        t={t}
        data={data}
        onDataChange={handleDataChange}
        markInitialized={markInitialized}
      />

      {/* User Settings */}
      <UserSettings
        t={t}
        data={data}
        onDataChange={handleDataChange}
      />

      {/* Launcher Settings */}
      <LauncherSettings
        t={t}
        gameExecutablePath={data.game_executable_path || ''}
        onGameExecutablePathChange={(path) => {
          latestVanillaCatalogRequestIdRef.current = undefined;
          setData(prev => ({
            ...prev,
            game_executable_path: path || undefined
          }));
          markChanged();
        }}
        discoverySupported={gameExecutableDiscoverySupported}
        discoveryLoaded={gameExecutableDiscoveryLoaded}
        discoveredPaths={gameExecutablePaths}
      />

      {/* MCP Server Config */}
      <McpServerConfig
        t={t}
        mcpServerConfig={data.mcp_server_config}
        onMcpServerConfigChange={handleMcpServerConfigChange}
        markInitialized={markInitialized}
      />

      {/* Assistant MCP Link */}
      <AssistantMcpLink t={t} />

      {/* Window Style */}
      <WindowStyle
        t={t}
        windowStyle={data.window_style}
        onWindowStyleChange={handleWindowStyleChange}
        markInitialized={markInitialized}
      />

      {/* Skin Options */}
      <SkinOptions
        t={t}
        skinInfo={data.skin_info}
        catalog={vanillaSkinCatalog}
        customSkins={customSkins}
        customPreview={customSkinPreview}
        onSkinInfoChange={handleSkinInfoChange}
        onSkinSelection={handleSkinSelection}
        onAddCustomSkin={(skinPath) => addCustomSkin(skinPath)}
        onRemoveCustomSkin={handleRemoveCustomSkin}
        markInitialized={markInitialized}
      />

      {/* Debug Keybindings */}
      <DebugKeybindings
        t={t}
        debugOptions={data.debug_options}
        debugExpanded={debugExpanded}
        setDebugExpanded={setDebugExpanded}
        activeKeyListener={activeKeyListener}
        setActiveKeyListener={setActiveKeyListener}
        onDebugOptionChange={handleDebugOptionChange}
        getKeyName={getKeyName}
        markInitialized={markInitialized}
      />
      </>
      )}

      {/* Floating Save Button */}
      {hasChanges && (
        <div className="floating-save-container">
          <button type="button" className="btn-primary" onClick={handleSave}>
            <span className="codicon codicon-save"></span>
            {t.saveChanges}
          </button>
        </div>
      )}
    </div>
  );
}

export default App;
