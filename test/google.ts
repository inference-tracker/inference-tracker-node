// Fakes for Google: a service account, its token endpoint, and Vertex and Gemini API answers.

import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FakeNetwork } from './harness.js';

export const usage = {
  promptTokenCount: 1300,
  candidatesTokenCount: 40,
  thoughtsTokenCount: 200,
  promptTokensDetails: [
    { modality: 'TEXT', tokenCount: 100 },
    { modality: 'IMAGE', tokenCount: 1200 },
  ],
  candidatesTokensDetails: [{ modality: 'TEXT', tokenCount: 40 }],
  trafficType: 'ON_DEMAND',
};

export function fakeServiceAccount(): string {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  const dir = mkdtempSync(path.join(tmpdir(), 'it-sa-'));
  const file = path.join(dir, 'sa.json');
  writeFileSync(file, JSON.stringify({ type: 'service_account', project_id: 'acme-proj', private_key_id: 'k1', private_key: privateKey, client_email: 'sa@acme-proj.iam.gserviceaccount.com', client_id: '1', token_uri: 'https://oauth2.googleapis.com/token' }));
  return file;
}

export function googleRoutes(n: FakeNetwork): void {
  n.route((r) => {
    if (r.host === 'oauth2.googleapis.com' && r.path === '/token') return { json: { access_token: 'fake-token', expires_in: 3600, token_type: 'Bearer' } };
    if (r.host.endsWith('aiplatform.googleapis.com')) {
      if (r.path.endsWith(':generateContent')) return { json: { candidates: [{ content: { role: 'model', parts: [{ text: '{"a":"secret"}' }] }, finishReason: 'STOP' }], usageMetadata: usage, modelVersion: 'gemini-3.8-flash', responseId: 'resp-g1' } };
      if (r.path.endsWith(':predictLongRunning')) return { json: { name: `${r.path.slice(r.path.indexOf('projects/'), r.path.indexOf(':'))}/operations/op-1` } };
      if (r.path.endsWith(':fetchPredictOperation')) {
        return { json: { name: r.json().operationName, done: true, response: { '@type': 'type.googleapis.com/cloud.ai.large_models.vision.GenerateVideoResponse', raiMediaFilteredCount: 0, videos: [{ bytesBase64Encoded: 'A'.repeat(300000), mimeType: 'video/mp4' }] } } };
      }
    }
    if (r.host === 'generativelanguage.googleapis.com' && r.path.includes(':streamGenerateContent')) {
      return {
        sse: [
          { candidates: [{ content: { parts: [{ text: 'sec' }] } }], usageMetadata: { promptTokenCount: 9 }, modelVersion: 'gemini-3.8-flash', responseId: 'resp-s' },
          { candidates: [{ content: { parts: [{ text: 'ret' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 3, totalTokenCount: 12 }, modelVersion: 'gemini-3.8-flash', responseId: 'resp-s' },
        ],
      };
    }
    return undefined;
  });
}

