import { it } from 'node:test';
import assert from 'node:assert/strict';
import { assertManagedBilibiliShell, assertManagedBilibiliMcp } from '../src/sandbox/managed-bilibili-policy.js';
it('blocks direct Bilibili shell and alternate MCP requests when opted in', () => {
  for (const command of ['curl https://api.bilibili.com/x/space/arc/search?mid=123', 'python -c "requests.get(\'https://b23.tv/foo\')"']) {
    assert.throws(() => assertManagedBilibiliShell(command, true), /managed_bilibili_required/);
  }
  for (const args of [{url:'https://space.bilibili.com/123'}, {query:'B站 UID 123 投稿'}]) {
    assert.throws(() => assertManagedBilibiliMcp('WebFetch', args, true), /managed_bilibili_required/);
  }
  assert.doesNotThrow(() => assertManagedBilibiliMcp('bilibili', {bvid:'BV1U2T9zKEA9'}, true));
  assert.doesNotThrow(() => assertManagedBilibiliShell('pwd', true));
  assert.doesNotThrow(() => assertManagedBilibiliShell('curl https://bilibili.com', false));
  assert.doesNotThrow(() => assertManagedBilibiliMcp('WebFetch', {url:'https://example.org'}, true));
});
