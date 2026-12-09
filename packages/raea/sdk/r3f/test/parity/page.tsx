// sdk/r3f's parity cases drawn by three.js (docs/r3f.feature R3F8): #/r3f?dir=in&case=basic draws an R3F scene in R3F's
// own <Canvas>; #/r3f?dir=out&case=basic draws a beiming-raea composition in a <Canvas> through <BeimingRaea>; dir=src draws the same
// composition from the R3F source the source export wrote for it. Each steps its clock to
// the case's frame (1/fps a step, as beiming-raea's <R3F> does), waits for what it loads, draws once and says "drawn".
import { Canvas, advance } from "@react-three/fiber"
import { useEffect, useRef, useState } from "react"
import * as THREE from "three"
import { INPUTS, OUTPUTS, SIZE } from "./fixtures"
import { PROGRAMS } from "./programs"
import type { ComponentType } from "react"
import { BeimingRaea } from "@beiming-raea/r3f/output/BeimingRaea"
import { loadShapes } from "@beiming-raea/r3f/three/geometry"
// the shape module tools/shape-wasm.sh builds into sdk/r3f/wasm, served by tools/serve.ts at /wasm/
const SHAPES = "/wasm/beiming-raea_shape_web.js"
// drei's <Environment preset> panoramas from tools/serve.ts, which fetches them (the page makes no outside request)
THREE.DefaultLoadingManager.setURLModifier((url) => url.replace(/^https:\/\/raw\.(githack|githubusercontent)\.com\/pmndrs\/drei-assets\//, "/drei-assets/"))

function Stepper({ frame, onDone }: { frame: number; onDone: () => void }) {
  useEffect(() => {
    let live = true
    void (async () => {
      // out of React's commit: <BeimingRaea> renders its composition with flushSync inside useFrame
      await new Promise((r) => setTimeout(r, 0))
      for (let i = 0; i <= frame; i++) advance(i / SIZE.fps, true)
      // what loads later (models, pictures, the shape module): wait for it, then draw that frame again
      const m = THREE.DefaultLoadingManager as unknown as { itemsLoaded?: number; itemsTotal?: number }
      for (let k = 0; k < 40 && live; k++) {
        await new Promise((r) => setTimeout(r, 100))
        if ((m.itemsLoaded ?? 0) >= (m.itemsTotal ?? 0) && k > 5) break
      }
      advance(frame / SIZE.fps + 1e-6, true)
      if (live) onDone()
    })()
    return () => { live = false }
  }, [])
  return null
}

/** a plain three.js program (programs.ts) on a real canvas: requestAnimationFrame is the page's own queue while it runs,
 *  stepped at i * 1000 / fps for i up to the case's frame, as beiming-raea's <Three> steps it */
function ProgramCase({ name, onDone }: { name: string; onDone: () => void }) {
  const ref = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const c = PROGRAMS[name]
    const queue = new Map<number, FrameRequestCallback>()
    let id = 0
    const was = [window.requestAnimationFrame, window.cancelAnimationFrame] as const
    window.requestAnimationFrame = (cb) => (queue.set(++id, cb), id)
    window.cancelAnimationFrame = (i) => void queue.delete(i)
    try {
      c.program(ref.current!)
      for (let i = 0; i <= c.frame; i++) {
        const due = [...queue.values()]
        queue.clear()
        for (const cb of due) cb((i * 1000) / SIZE.fps)
      }
    } finally {
      ;[window.requestAnimationFrame, window.cancelAnimationFrame] = was
    }
    onDone()
  }, [])
  return <canvas ref={ref} width={SIZE.width} height={SIZE.height} style={{ width: SIZE.width, height: SIZE.height, display: "block" }} />
}

/** `sources`: the output cases as R3F source, each its module's <Scene> (the source export's, which tools/serve.ts writes
 * into test/parity/gen and hands to the page) */
export default function R3FParityPage({ sources = {} }: { sources?: Record<string, ComponentType<{ frame?: number }>> }) {
  const q = new URLSearchParams(location.hash.split("?")[1] ?? "")
  const dir = q.get("dir") ?? "in", name = q.get("case") ?? "basic"
  const [note, setNote] = useState("drawing")
  const [ready, setReady] = useState(dir !== "out")
  useEffect(() => {
    if (dir === "out") void loadShapes(SHAPES).then(() => setReady(true), (e) => setNote(`error: ${e}`))
  }, [])
  const done = () => setNote("drawn")
  const style = { width: SIZE.width, height: SIZE.height }
  if (dir === "in" && PROGRAMS[name]) {
    return (
      <div style={{ background: "#000", ...style }}>
        <ProgramCase name={name} onDone={done} />
        <div className="font-mono" style={{ position: "fixed", left: 0, top: SIZE.height + 4, color: "#fff" }}>{note}</div>
      </div>
    )
  }
  if (dir === "in") {
    const c = INPUTS[name]
    return (
      <div style={{ background: "#000", ...style }}>
        <Canvas frameloop="never" dpr={1} gl={{ preserveDrawingBuffer: true }} style={style} {...(c.canvas as object)}>
          {c.scene()}
          <Stepper frame={c.frame} onDone={done} />
        </Canvas>
        <div className="font-mono" style={{ position: "fixed", left: 0, top: SIZE.height + 4, color: "#fff" }}>{note}</div>
      </div>
    )
  }
  const c = OUTPUTS[name]
  if (dir === "src") {
    const S = sources[name]
    return (
      <div style={{ background: "#000", ...style }}>
        <Canvas frameloop="never" dpr={1} shadows gl={{ preserveDrawingBuffer: true }} style={style}>
          <S frame={c.frame} />
          <Stepper frame={c.frame} onDone={done} />
        </Canvas>
        <div className="font-mono" style={{ position: "fixed", left: 0, top: SIZE.height + 4, color: "#fff" }}>{note}</div>
      </div>
    )
  }
  return (
    <div style={{ background: "#000", ...style }}>
      {ready && (
        <Canvas frameloop="never" dpr={1} shadows gl={{ preserveDrawingBuffer: true }} style={style}>
          <BeimingRaea component={c.component} frame={c.frame} width={SIZE.width} height={SIZE.height} fps={SIZE.fps} durationInFrames={c.frame + 1} />
          <Stepper frame={c.frame} onDone={done} />
        </Canvas>
      )}
      <div className="font-mono" style={{ position: "fixed", left: 0, top: SIZE.height + 4, color: "#fff" }}>{note}</div>
    </div>
  )
}
