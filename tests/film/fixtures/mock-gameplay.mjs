// 测试夹具 · 光追场景库 @threert/gameplay 的替身，拷进假场景库用。宿主的走法和真的一样：
// setup 建一次场景；setState、seek 各跑一遍逐帧，再把场景交给引擎；sync 只交（渲染程序在 Promise 回调跑完后调）。
export const defineGame = game => game;
export function installNodeHost(game) {
  let built, state = { ...game.state }, time = 0;
  const tx = { set(k, v) { state[k] = v; } };
  const sync = () => { globalThis.__engine.object(1, { name: 'scene', parent: null, scene: JSON.stringify(built.scene) }); };
  const show = () => { game.frame?.({ state, time, scene: built.scene }); sync(); };
  globalThis.__threert = {
    setup() { built = game.setup({}); show(); },
    setState(json) {
      const payload = JSON.parse(json);
      if (typeof game.handlers?.set === 'function') game.handlers.set(tx, payload);
      else state = payload;
      show();
    },
    seek(t) { time = t; show(); },
    sync,
  };
}
