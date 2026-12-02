import init from './vendor/manifold.mjs';
import { designMold } from './mold.mjs';

self.onmessage = async ({data}) => {
  try {
    const api = await init();
    api.setup();
    const meshes = designMold(api, data.position, data.index, data.options);
    self.postMessage({meshes}, meshes.flatMap(m => [m.position.buffer,m.index.buffer]));
  } catch (e) {
    self.postMessage({error: e.message || '닫힌 솔리드를 불러온 뒤 다시 시도하세요.'});
  }
};
