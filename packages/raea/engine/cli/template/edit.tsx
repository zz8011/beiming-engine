// The edit: a React composition rendered by beiming-raea (`beiming-raea render`). The clips come from cuts.ts (`beiming-raea cut` writes it),
// the parts from components/ (`beiming-raea make component add` copies them in; they're yours to change), the look from brand/brand.css.
// Change anything here: layout, timing, what plays when. `beiming-raea check` renders it and says what's wrong.
import { AbsoluteFill, Audio, Composition, Sequence, Series, Video, registerRoot } from "beiming-raea";
import { cutaways, cuts, edit, frames, punchIn, total } from "./cuts";
import { css } from "./styles.gen";

// Before any cuts: a card saying what comes next, three seconds long. Its colours are its own on purpose, not a brand's
// (`beiming-raea brand SITE` writes brand/brand.css); delete it once the edit has clips.
function Start() {
  return (
    <AbsoluteFill style={{ background: "#14120f", color: "#f2ede4", justifyContent: "center", padding: "0 8%", fontFamily: "Helvetica, Arial, sans-serif" }}>
      <div style={{ fontSize: edit.width * 0.11, fontWeight: 700, letterSpacing: "-0.02em" }}>beiming-raea</div>
      <div style={{ fontSize: edit.width * 0.04, marginTop: edit.width * 0.03, lineHeight: 1.4, opacity: 0.8 }}>
        No clips yet. Run beiming-raea cut on a take to put its footage in cuts.ts, and this edit plays it.
      </div>
    </AbsoluteFill>
  );
}

function Edit() {
  if (cuts.length === 0) return <Start />;
  return (
    <AbsoluteFill className="bg-brand-bg">
      <style>{css}</style>
      <Series>
        {cuts.map((c, i) => (
          <Series.Sequence key={i} durationInFrames={frames(c)}>
            {/* a talking take: <FaceFrame>; a screen recording: <ScreenFit> (`beiming-raea frame TAKE` says which); a take with
                sound alone (a voice recording) plays under whatever you put in its place */}
            {c.kind === "audio" ? (
              <Audio src={c.src} startFrom={Math.round(c.from * edit.fps)} endAt={Math.round(c.to * edit.fps)} gainDb={c.gainDb} />
            ) : (
              // a jump cut (c.jump: the same take with time skipped) reframes: punchIn(i) alternates 1 and 1.15
              <Video src={c.src} startFrom={Math.round(c.from * edit.fps)} endAt={Math.round(c.to * edit.fps)} gainDb={c.gainDb} style={{ width: "100%", height: "100%", objectFit: "cover", transform: `scale(${punchIn(i)})` }} />
            )}
          </Series.Sequence>
        ))}
      </Series>
      {/* cutaways (beiming-raea cut --cutaway): a picture over a join, muted, while the lines' sound runs under it */}
      {cutaways.map((c, i) => (
        <Sequence key={`away${i}`} from={c.start} durationInFrames={frames(c)}>
          <Video src={c.src} muted startFrom={Math.round(c.from * edit.fps)} endAt={Math.round(c.to * edit.fps)} style={{ width: "100%", height: "100%", objectFit: "cover" }} />
        </Sequence>
      ))}
    </AbsoluteFill>
  );
}

registerRoot(() => <Composition id="edit" component={Edit} width={edit.width} height={edit.height} fps={edit.fps} durationInFrames={total || edit.fps * 3} />);
