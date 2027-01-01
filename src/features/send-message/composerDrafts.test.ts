import { describe, expect, it } from 'vitest';
import {
  clearDraft,
  loadDraft,
  saveDraft,
  type DraftStorage,
} from './composerDrafts';

function fakeStorage(initial?: Record<string, string>): DraftStorage & {
  dump(): Record<string, string>;
} {
  const map = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => void map.set(key, value),
    removeItem: (key) => void map.delete(key),
    dump: () => Object.fromEntries(map),
  };
}

describe('composerDrafts', () => {
  it('round-trip: salva e recupera o rascunho da sessão', () => {
    const storage = fakeStorage();
    saveDraft('agent:main:chat-1', 'olá, mundo', storage);
    expect(loadDraft('agent:main:chat-1', storage)).toBe('olá, mundo');
  });

  it('rascunhos de sessões diferentes são isolados', () => {
    const storage = fakeStorage();
    saveDraft('agent:main:chat-1', 'rascunho A', storage);
    saveDraft('agent:main:chat-2', 'rascunho B', storage);
    expect(loadDraft('agent:main:chat-1', storage)).toBe('rascunho A');
    expect(loadDraft('agent:main:chat-2', storage)).toBe('rascunho B');
  });

  it('sessão sem rascunho retorna string vazia', () => {
    const storage = fakeStorage();
    expect(loadDraft('agent:main:inexistente', storage)).toBe('');
  });

  it('salvar texto vazio remove o rascunho da sessão', () => {
    const storage = fakeStorage();
    saveDraft('agent:main:chat-1', 'algum texto', storage);
    saveDraft('agent:main:chat-1', '', storage);
    expect(loadDraft('agent:main:chat-1', storage)).toBe('');
  });

  it('clearDraft apaga o rascunho (envio com sucesso)', () => {
    const storage = fakeStorage();
    saveDraft('agent:main:chat-1', 'mensagem pronta', storage);
    clearDraft('agent:main:chat-1', storage);
    expect(loadDraft('agent:main:chat-1', storage)).toBe('');
  });

  it('storage corrompido não quebra (retorna vazio)', () => {
    const storage = fakeStorage({ 'painel:composer-drafts:v1': '{json inválido!!!' });
    expect(loadDraft('agent:main:chat-1', storage)).toBe('');
    saveDraft('agent:main:chat-1', 'novo', storage);
    expect(loadDraft('agent:main:chat-1', storage)).toBe('novo');
  });

  it('storage null (localStorage indisponível) é no-op sem lançar', () => {
    expect(() => saveDraft('agent:main:chat-1', 'x', null)).not.toThrow();
    expect(loadDraft('agent:main:chat-1', null)).toBe('');
  });

  it('limite de rascunhos: mantém os mais recentes (MAX_DRAFTS=100)', () => {
    const storage = fakeStorage();
    for (let i = 0; i < 105; i++) {
      saveDraft(`sessao-${i}`, `texto ${i}`, storage);
    }
    expect(loadDraft('sessao-0', storage)).toBe('');
    expect(loadDraft('sessao-4', storage)).toBe('');
    expect(loadDraft('sessao-5', storage)).toBe('texto 5');
    expect(loadDraft('sessao-104', storage)).toBe('texto 104');
  });
});
