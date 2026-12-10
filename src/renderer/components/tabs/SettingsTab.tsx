import React, { useState, useEffect, useRef, useCallback } from 'react';

interface CustomApiGroup {
  id: string;
  name: string;
  baseUrl: string;
  apiKey: string;
  models: string;
}

// Generate a stable unique id for a custom API group.
function genGroupId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof (crypto as any).randomUUID === 'function') {
      return (crypto as any).randomUUID();
    }
  } catch {
    // fall through to the manual generator
  }
  return 'grp_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
}

const SettingsTab: React.FC = () => {
  const [openRouterApiKey, setOpenRouterApiKey] = useState('');
  const [inferenceModels, setInferenceModels] = useState('');
  const [validationModels, setValidationModels] = useState(''); // Reserved for future release
  const [veniceApiKey, setVeniceApiKey] = useState('');
  const [veniceInferenceModels, setVeniceInferenceModels] = useState('');
  const [customApiGroups, setCustomApiGroups] = useState<CustomApiGroup[]>([]);
  const [saveStatus, setSaveStatus] = useState<'idle' | 'success' | 'error'>('idle');
  const [isApiKeyFocused, setIsApiKeyFocused] = useState(false);
  const isInitialLoad = useRef(true);
  // Serialized snapshot of the last persisted settings, used for change detection.
  const lastSavedSettingsRef = useRef<string | null>(null);

  // Load settings on mount
  useEffect(() => {
    const loadSettings = async () => {
      try {
        const settings = await window.electronAPI.getApiSettings();
        setOpenRouterApiKey(settings.openRouterApiKey || '');
        setInferenceModels(settings.inferenceModels || '');
        setValidationModels(settings.validationModels || '');
        setVeniceApiKey(settings.veniceApiKey || '');
        setVeniceInferenceModels(settings.veniceInferenceModels || '');

        // Load custom OpenAI-compatible API groups and seed at least 2 editable
        // groups by default. More groups can be added dynamically by the user.
        const loadedGroups = Array.isArray(settings.customApiGroups)
          ? (settings.customApiGroups as CustomApiGroup[])
          : [];
        const seededGroups = [...loadedGroups];
        while (seededGroups.length < 2) {
          seededGroups.push({ id: genGroupId(), name: 'Custom API ' + (seededGroups.length + 1), baseUrl: '', apiKey: '', models: '' });
        }
        setCustomApiGroups(seededGroups);

        // Store loaded values as the baseline for change detection (using the
        // seeded groups so the padded defaults do not trigger a spurious save).
        lastSavedSettingsRef.current = JSON.stringify({
          openRouterApiKey: settings.openRouterApiKey || '',
          inferenceModels: settings.inferenceModels || '',
          validationModels: settings.validationModels || '',
          veniceApiKey: settings.veniceApiKey || '',
          veniceInferenceModels: settings.veniceInferenceModels || '',
          customApiGroups: seededGroups,
        });
      } catch (err) {
        console.error('Failed to load API settings:', err);
      } finally {
        isInitialLoad.current = false;
      }
    };
    loadSettings();
  }, []);

  const doSave = useCallback(async (payload: {
    openRouterApiKey: string;
    inferenceModels: string;
    validationModels: string;
    veniceApiKey: string;
    veniceInferenceModels: string;
    customApiGroups: CustomApiGroup[];
  }) => {
    try {
      await window.electronAPI.saveApiSettings(payload as any);
      setSaveStatus('success');
      setTimeout(() => setSaveStatus('idle'), 2000);
      return; // keep promise resolution
    } catch (err) {
      console.error('Failed to save settings:', err);
      setSaveStatus('error');
      setTimeout(() => setSaveStatus('idle'), 2000);
      throw err; // re-throw to allow .catch in the effect
    }
  }, []);

  // Debounced auto-save only when any field has changed from the last saved state
  useEffect(() => {
    if (isInitialLoad.current) return;

    const current = {
      openRouterApiKey,
      inferenceModels,
      validationModels,
      veniceApiKey,
      veniceInferenceModels,
      customApiGroups,
    };
    const serialized = JSON.stringify(current);
    // Skip save if no changes since last successful save
    if (lastSavedSettingsRef.current === serialized) {
      return;
    }

    const timer = setTimeout(() => {
      doSave(current)
        .then(() => {
          // Update snapshot on successful save
          lastSavedSettingsRef.current = serialized;
        })
        .catch(() => {
          // On error, keep old snapshot so retry may happen on next change
        });
    }, 600);
    return () => clearTimeout(timer);
  }, [openRouterApiKey, inferenceModels, validationModels, veniceApiKey, veniceInferenceModels, customApiGroups, doSave]);

  const handleImport = async () => {
    try {
      const filePath = await window.electronAPI.openFileDialog({
        filters: [{ name: 'JSON', extensions: ['json'] }]
      });
      if (!filePath) return;

      const fileData = await window.electronAPI.readFile(filePath);
      const settings = JSON.parse(fileData.content);
      // Validate fields
      if (typeof settings.openRouterApiKey === 'string') setOpenRouterApiKey(settings.openRouterApiKey);
      if (typeof settings.inferenceModels === 'string') setInferenceModels(settings.inferenceModels);
      if (typeof settings.validationModels === 'string') setValidationModels(settings.validationModels);
      if (typeof settings.veniceApiKey === 'string') setVeniceApiKey(settings.veniceApiKey);
      if (typeof settings.veniceInferenceModels === 'string') setVeniceInferenceModels(settings.veniceInferenceModels);
      if (Array.isArray(settings.customApiGroups)) {
        setCustomApiGroups(
          settings.customApiGroups
            .filter((g: any) => g && typeof g === 'object')
            .map((g: any) => ({
              id: typeof g.id === 'string' && g.id ? g.id : genGroupId(),
              name: typeof g.name === 'string' ? g.name : '',
              baseUrl: typeof g.baseUrl === 'string' ? g.baseUrl : '',
              apiKey: typeof g.apiKey === 'string' ? g.apiKey : '',
              models: typeof g.models === 'string' ? g.models : '',
            }))
        );
      }
    } catch (err) {
      console.error('Import failed:', err);
      alert('Failed to import settings. Please check the file format.');
    }
  };

  const handleExport = async () => {
    try {
      const filePath = await window.electronAPI.saveFileDialog({
        filters: [{ name: 'JSON', extensions: ['json'] }]
      });
      if (!filePath) return;

      const settings = { openRouterApiKey, inferenceModels, validationModels, veniceApiKey, veniceInferenceModels, customApiGroups };
      await window.electronAPI.writeFile(filePath, JSON.stringify(settings, null, 2));
      alert('Settings exported successfully.');
    } catch (err) {
      console.error('Export failed:', err);
      alert('Failed to export settings.');
    }
  };

  // ── Custom API group helpers ──
  const updateGroup = (id: string, field: keyof CustomApiGroup, value: string) => {
    setCustomApiGroups((prev) => prev.map((g) => (g.id === id ? { ...g, [field]: value } : g)));
  };

  const addGroup = () => {
    setCustomApiGroups((prev) => [
      ...prev,
      { id: genGroupId(), name: 'Custom API ' + (prev.length + 1), baseUrl: '', apiKey: '', models: '' },
    ]);
  };

  const removeGroup = (id: string) => {
    setCustomApiGroups((prev) => prev.filter((g) => g.id !== id));
  };

  return (
    <div className="settings-tab">
      <h3>Settings</h3>

      {/* OpenRouter Settings */}
      <div className="settings-group">
        <h4 style={{ color: '#e0e0e0', marginBottom: '12px' }}>OpenRouter</h4>
        <div className="settings-field">
          <label htmlFor="openRouterApiKey">OpenRouter API Key</label>
          <input
            id="openRouterApiKey"
            type={isApiKeyFocused ? 'text' : 'password'}
            value={openRouterApiKey}
            onChange={(e) => setOpenRouterApiKey(e.target.value)}
            onFocus={() => setIsApiKeyFocused(true)}
            onBlur={() => setIsApiKeyFocused(false)}
            placeholder="Enter your OpenRouter API key"
            className="settings-input"
          />
          <small className="settings-hint">The key is hidden by default and becomes visible only when the field has focus.</small>
        </div>
        <div className="settings-field">
          <label htmlFor="inferenceModels">Models for Inference</label>
          <textarea
            id="inferenceModels"
            value={inferenceModels}
            onChange={(e) => setInferenceModels(e.target.value)}
            placeholder='"model1", "model2", ...'
            className="settings-input settings-textarea"
            rows={3}
            title="Enter model names as quoted strings separated by commas, one per line or comma-separated"
          />
          <small className="settings-hint">Multiple models: use quoted strings separated by commas, e.g. "gpt-4", "claude-3"</small>
        </div>
      </div>

      {/* Venice Settings */}
      <div className="settings-group">
        <h4 style={{ color: '#e0e0e0' }}>Venice</h4>
        <div style={{ color: '#666', marginBottom: '12px', fontSize: '12px', fontStyle: 'italic', fontWeight: '500' }}>Strict Privacy Protection and Data Security Provided</div>
        <div className="settings-field">
          <label htmlFor="veniceApiKey">Venice API Key</label>
          <input
            id="veniceApiKey"
            type="password"
            value={veniceApiKey}
            onChange={(e) => setVeniceApiKey(e.target.value)}
            placeholder="Enter your Venice API key"
            className="settings-input"
          />
          <small className="settings-hint">Enter your Venice API key.</small>
        </div>
        <div className="settings-field">
          <label htmlFor="veniceInferenceModels">Models for Inference</label>
          <textarea
            id="veniceInferenceModels"
            value={veniceInferenceModels}
            onChange={(e) => setVeniceInferenceModels(e.target.value)}
            placeholder='"model1", "model2", ...'
            className="settings-input settings-textarea"
            rows={3}
            title="Enter model names as quoted strings separated by commas"
          />
          <small className="settings-hint">Multiple models: use quoted strings separated by commas, e.g. "model-1", "model-2"</small>
        </div>
      </div>

      {/* Custom OpenAI-compatible API groups (dynamically extensible) */}
      {customApiGroups.map((group, idx) => (
        <div className="settings-group" key={group.id}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
            <h4 style={{ color: '#e0e0e0', margin: 0 }}>{group.name || ('Custom API ' + (idx + 1))}</h4>
            <button className="settings-button" onClick={() => removeGroup(group.id)} title="Remove this custom API group">
              Remove
            </button>
          </div>
          <div style={{ color: '#666', marginBottom: '12px', fontSize: '12px', fontStyle: 'italic', fontWeight: '500' }}>OpenAI-compatible Chat Completions API</div>
          <div className="settings-field">
            <label htmlFor={'customName-' + group.id}>API Name</label>
            <input
              id={'customName-' + group.id}
              type="text"
              value={group.name}
              onChange={(e) => updateGroup(group.id, 'name', e.target.value)}
              placeholder="e.g. My Local LLM"
              className="settings-input"
            />
            <small className="settings-hint">Shown in the API provider dropdown on the Prompt tab.</small>
          </div>
          <div className="settings-field">
            <label htmlFor={'customBaseUrl-' + group.id}>Base URL</label>
            <input
              id={'customBaseUrl-' + group.id}
              type="text"
              value={group.baseUrl}
              onChange={(e) => updateGroup(group.id, 'baseUrl', e.target.value)}
              placeholder="https://api.example.com/v1"
              className="settings-input"
            />
            <small className="settings-hint">OpenAI-compatible base URL (the part before /chat/completions).</small>
          </div>
          <div className="settings-field">
            <label htmlFor={'customApiKey-' + group.id}>API Key</label>
            <input
              id={'customApiKey-' + group.id}
              type="password"
              value={group.apiKey}
              onChange={(e) => updateGroup(group.id, 'apiKey', e.target.value)}
              placeholder="Enter the API key"
              className="settings-input"
            />
            <small className="settings-hint">Stored locally and sent only to this group's base URL.</small>
          </div>
          <div className="settings-field">
            <label htmlFor={'customModels-' + group.id}>Models for Inference</label>
            <textarea
              id={'customModels-' + group.id}
              value={group.models}
              onChange={(e) => updateGroup(group.id, 'models', e.target.value)}
              placeholder='"model1", "model2", ...'
              className="settings-input settings-textarea"
              rows={3}
              title="Enter model names as quoted strings separated by commas"
            />
            <small className="settings-hint">Multiple models: use quoted strings separated by commas, e.g. "gpt-4o", "llama-3.1"</small>
          </div>
        </div>
      ))}

      <div className="settings-actions">
        <button className="settings-button" onClick={addGroup} title="Add another custom OpenAI-compatible API group">
          + Add API Group
        </button>
      </div>

      <div className="settings-actions">
        <button className="settings-button" onClick={handleImport}>
          Import
        </button>
        <button className="settings-button" onClick={handleExport}>
          Export
        </button>
        {saveStatus === 'success' && <span className="settings-status success">✓ Saved</span>}
        {saveStatus === 'error' && <span className="settings-status error">✗ Save failed</span>}
      </div>
    </div>
  );
};

export default SettingsTab;
