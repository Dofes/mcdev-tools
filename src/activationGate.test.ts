import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveExtensionFeatureGate } from './activationGate';

test('shows project operations for a workspace not recognized by the legacy Add-on heuristic', () => {
    assert.deepEqual(resolveExtensionFeatureGate(true, false, false), {
        gameFeaturesEnabled: false,
        sidebarVisible: true
    });
});

test('preserves the existing Add-on and explicit game-feature gates', () => {
    assert.deepEqual(resolveExtensionFeatureGate(true, false, true), {
        gameFeaturesEnabled: true,
        sidebarVisible: true
    });
    assert.deepEqual(resolveExtensionFeatureGate(false, true, false), {
        gameFeaturesEnabled: true,
        sidebarVisible: true
    });
});

test('keeps the sidebar reachable without a workspace so it can show the actionable prompt', () => {
    assert.deepEqual(resolveExtensionFeatureGate(false, false, false), {
        gameFeaturesEnabled: false,
        sidebarVisible: true
    });
});
