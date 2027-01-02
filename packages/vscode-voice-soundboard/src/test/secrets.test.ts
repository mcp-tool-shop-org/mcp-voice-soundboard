import { describe, it, expect, vi, beforeEach } from 'vitest';
import { workspace, createMockSecretStorage } from 'vscode';
import {
  OPENAI_API_KEY_SECRET,
  deleteStoredApiKey,
  getStoredApiKey,
  migratePlaintextApiKey,
  setStoredApiKey,
} from '../secrets.js';

describe('secrets (SecretStorage + plaintext migration)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('stores, reads, trims, and deletes keys in SecretStorage', async () => {
    const secrets = createMockSecretStorage();
    expect(await getStoredApiKey(secrets as never)).toBe('');

    await setStoredApiKey(secrets as never, '  sk-test-123  ');
    expect(await getStoredApiKey(secrets as never)).toBe('sk-test-123');

    await setStoredApiKey(secrets as never, '   ');
    expect(secrets.delete).toHaveBeenCalledWith(OPENAI_API_KEY_SECRET);
    expect(await getStoredApiKey(secrets as never)).toBe('');

    await setStoredApiKey(secrets as never, 'sk-again');
    await deleteStoredApiKey(secrets as never);
    expect(await getStoredApiKey(secrets as never)).toBe('');
  });

  it('migrates plaintext setting into SecretStorage and clears settings.json', async () => {
    const updateMock = vi.fn().mockResolvedValue(undefined);
    vi.mocked(workspace.getConfiguration).mockReturnValue({
      get: vi.fn(),
      update: updateMock,
      inspect: vi.fn(() => ({
        globalValue: 'sk-old-global',
        workspaceValue: 'sk-old-workspace',
      })),
    } as never);

    const secrets = createMockSecretStorage();
    const res = await migratePlaintextApiKey(secrets as never);

    expect(res).toEqual({ migrated: true, apiKey: 'sk-old-global' });
    expect(secrets.store).toHaveBeenCalledWith(OPENAI_API_KEY_SECRET, 'sk-old-global');
    expect(updateMock).toHaveBeenCalledWith('openaiApiKey', undefined, 1);
    expect(updateMock).toHaveBeenCalledWith('openaiApiKey', undefined, 2);
  });

  it('preserves existing SecretStorage key while wiping leftover plaintext settings', async () => {
    const updateMock = vi.fn().mockResolvedValue(undefined);
    vi.mocked(workspace.getConfiguration).mockReturnValue({
      get: vi.fn(),
      update: updateMock,
      inspect: vi.fn(() => ({ globalValue: 'sk-stale-plain' })),
    } as never);

    const secrets = createMockSecretStorage({ [OPENAI_API_KEY_SECRET]: 'sk-existing-secret' });
    const res = await migratePlaintextApiKey(secrets as never);

    expect(res).toEqual({ migrated: true, apiKey: 'sk-existing-secret' });
    expect(secrets.store).not.toHaveBeenCalled();
    expect(updateMock).toHaveBeenCalledWith('openaiApiKey', undefined, 1);
  });
});
