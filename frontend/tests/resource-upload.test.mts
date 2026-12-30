import test from 'node:test';
import assert from 'node:assert/strict';
import { uploadModelFolder, uploadVmd } from '../src/io/assets.ts';
import { uploadReferenceVideo } from '../src/io/media.ts';

function file(path: string, value: string) {
  const item = new File([value], path.split('/').pop()!);
  return Object.defineProperty(item, 'webkitRelativePath', { value: path });
}

test('资源命中仅发送预检，不上传正文；整包忽略外层目录和文件顺序', async t => {
  const urls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(init.method ?? 'GET', 'GET');
    assert.equal(init.body, undefined);
    assert.match(url, /\/lookup\?/);
    urls.push(url);
    return Response.json({ id: 'existing', reused: true });
  });
  await uploadReferenceVideo(file('test.mp4', 'video'));
  await uploadVmd('motion', new Uint8Array([1, 2, 3]));
  await uploadModelFolder([file('old/a.pmx', 'p'), file('old/贴图.png', 'a')]);
  await uploadModelFolder([file('new/贴图.png', 'a'), file('new/a.pmx', 'p')]);
  await uploadModelFolder([file('old/a.pmx', 'p'), file('old/贴图.png', 'b')]);
  assert.equal(urls.length, 5);
  assert.equal(urls[2], urls[3]);
  assert.notEqual(urls[2], urls[4]);
});
