export interface ExtensionFeatureGate {
    /** Existing game launch/debug affordances and keybindings. */
    readonly gameFeaturesEnabled: boolean;
    /** Configuration/project-operations sidebar registration and visibility. */
    readonly sidebarVisible: boolean;
}

/**
 * Keep the legacy game-feature gate independent from project inspection.
 *
 * The extension project inspector supports more layouts than the old lightweight
 * Add-on heuristic (for example script packs and gameplay maps), and the
 * sidebar also owns the actionable prompt shown before a workspace is opened.
 * It therefore remains visible independently of the game-feature gate.
 */
export function resolveExtensionFeatureGate(
    _hasWorkspace: boolean,
    userEnabled: boolean,
    legacyAddonDetected: boolean
): ExtensionFeatureGate {
    const gameFeaturesEnabled = userEnabled || legacyAddonDetected;
    return {
        gameFeaturesEnabled,
        // The sidebar itself contains the actionable no-workspace state and must
        // remain reachable even before a folder is opened.
        sidebarVisible: true
    };
}
