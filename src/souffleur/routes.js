// The Souffleur's part of the JSON API.

import { publicRules } from './rules.js';

export function souffleurRoutes(r, souffleur) {
  const { store } = souffleur;
  const at = '/api/souffleur';

  r.on('GET', `${at}/rules`, () => ({ rules: publicRules() }));

  r.on('POST', `${at}/enhance`, ({ body }) => souffleur.enhance(body));
  r.on('GET', `${at}/prompts`, ({ query }) => ({
    items: store.listPrompts({ q: query.get('q') ?? '', target: query.get('target'), status: query.get('status'), tag: query.get('tag') }),
    tags: store.allTags(),
    total: store.prompts.length,
  }));
  r.on('GET', `${at}/prompts/:id`, ({ params }) => withRatings(store, store.find('prompts', params.id)));
  r.on('PUT', `${at}/prompts/:id`, ({ params, body }) => {
    if (body.text !== undefined) souffleur.edit(params.id, body.text, body.rev);
    const { title, tags, status, target } = body;
    if ([title, tags, status, target].some((v) => v !== undefined)) store.updatePrompt(params.id, { title, tags, status, target });
    return store.find('prompts', params.id);
  });
  r.on('POST', `${at}/prompts/:id/restore`, ({ params, body }) => store.restorePrompt(params.id, body.rev));
  r.on('POST', `${at}/prompts/:id/branch`, ({ params, body }) => store.branchPrompt(params.id, body.rev));
  r.on('DELETE', `${at}/prompts/:id`, ({ params }) => store.remove('prompts', params.id));

  r.on('GET', `${at}/notes`, () => ({ items: [...store.notes].sort((a, b) => b.updatedAt - a.updatedAt) }));
  r.on('GET', `${at}/notes/export`, () => ({ markdown: store.exportNotes() }));
  r.on('POST', `${at}/notes`, ({ body }) => store.saveNote(null, body));
  r.on('POST', `${at}/notes/suggest`, ({ body }) => ({ notes: souffleur.suggest({ text: String(body.text ?? '') }) }));
  r.on('POST', `${at}/notes/import`, ({ body }) => store.importNotes(body.markdown));
  r.on('PUT', `${at}/notes/:id`, ({ params, body }) => store.saveNote(params.id, body));
  r.on('POST', `${at}/notes/:id/restore`, ({ params, body }) => store.restoreNote(params.id, body.rev));
  r.on('DELETE', `${at}/notes/:id`, ({ params }) => store.remove('notes', params.id));

  r.on('GET', `${at}/learnings`, () => ({ items: store.publicLearnings(), ledger: store.ledger(60) }));
  r.on('POST', `${at}/learnings`, ({ body }) => store.addLearning({ text: body.text, scope: body.scope }));
  r.on('POST', `${at}/learnings/learn`, () => souffleur.learn());
  r.on('POST', `${at}/learnings/undo`, ({ body }) => store.undoLearning(body.ledgerId));
  r.on('PUT', `${at}/learnings/:id`, ({ params, body }) => store.updateLearning(params.id, body));

  r.on('GET', `${at}/dispatches`, () => ({ items: store.dispatches(150) }));
  r.on('POST', `${at}/dispatches/:id/correct`, ({ params, body }) => souffleur.correct(params.id, body.text));
  r.on('POST', `${at}/dispatches/:id/save`, ({ params }) => souffleur.saveDispatch(params.id));
  r.on('POST', `${at}/rate`, ({ body }) => souffleur.rate(body));
}

function withRatings(store, prompt) {
  const ratings = store.ratings();
  return { ...prompt, revisions: prompt.revisions.map((r) => ({ ...r, rating: ratings.get(`prompt:${prompt.id}:${r.rev}`)?.rating ?? 0 })) };
}
