@spec
Feature: Notice: a 3D scene's faults judged as a viewer of the shot would see them, by a small model that learns
  Shane, 2026-11-27: "we often have props that clip into things or walls ... everything always clips, and then a vision
  model just never picks it up because it doesn't know the context." He asked whether a model could read a scene from
  its own 3D (its parts, their names, their geometry) and say what's wrong semantically (a cup not on its surface, a
  prop through a wall, two faces in one plane flickering like camo), and learn more of it over time, small and fast
  enough to run everywhere (Core ML). Motion too: knees buckling in a walk, fingers twisting round a grip, a thumb
  through a gun's handle, which no still shows.

  What raea already had. The geometry checks were further along than the clipping suggests: `raea scene lint`
  (raea-sys-contact) finds floating, sunk, in-the-air and clipping parts from their real triangles, and z-fighting
  (core/zfight, MK8); the render's own clip check reports overlaps where the camera sees them; the motion lint
  (sdk/character lint.ts) finds jerks and knee buckles against the motion library's own range.

  Why clipping still got through, measured 11-27 on room 106 of the Halcyon (approved that day): `raea scene lint`
  said 32 errors and 11 warnings. Most were a room's shell meeting itself where no camera can look (wall slabs into
  the ceiling slab, the carpet's edge under the walls), beside real ones (socks 3.4 mm over the carpet, a sun hat 4 mm
  over the table). A list where most errors don't matter gets skimmed, and the clip that shows goes with the rest.
  Every exception so far was a hand-set constant (SEATED, CARCASS, ENCLOSED, INSIDE ...), one per scene's new noise.
  So what was missing was judgment, not detection: is it seen, is it large enough on screen to read, and is it meant.

  What others do (11-27 survey). No published system finds clipping from pixels: Holodeck, LayoutVLM, Scenethesis,
  PAT3D and phi-Scene all measure collisions, penetration depth and floating distance from geometry, and use a
  vision-language model only for intent, on marked-up renders. VLMs remain weak at physical plausibility, and a CVPR
  2026 study (the Motion Turing Test) found multimodal LLMs inadequate at judging motion. For motion the
  strongest result is a small learned critic: MotionCritic (ICLR 2025, a 3-layer DSTformer on SMPL joints) agrees with
  people's preferences 85% of the time where jerk, foot contact and penetration heuristics get 54-72%.

  The model this file sets:
    1. Geometry finds every candidate (the lint, unchanged: make's gates read it as they did).
    2. Sight judges each one per shot: every frame's camera, the scene's real triangles in a BVH, whether the fault's
       spots are in frame, facing the camera and not behind any part, and how many pixels its gap, depth or patch
       covers (systems/notice sight.rs).
    3. A small model says how likely each is to read as a fault: logistic regression over 16 features (kind, seen,
       share of frames, log pixels, log millimetres, structural, soft, small) plus learned weights for the words of
       the parts' names keyed by kind ("air:map"), starting from a written prior (model.rs). It runs in microseconds;
       Core ML isn't needed for it. A model that needs one (the motion critic, NT11) runs on MLX or Core ML.
    4. It learns from verdicts kept beside each project: findings marked real or fine, and findings that went away
       because someone moved a part (labels.rs). `raea scene faults train` fits it to every project's verdicts.

  Rule: Judging the lint's findings by sight (built: systems/notice, apps/scene faults.rs)

    @done
    Scenario: NT1. Every frame's camera asked
      Given `raea scene faults EDIT.tsx [--composition ID] [--frame N]`
      Then the composition is stepped without drawing, the lint runs on frame N, and each fault it finds is judged
        over up to 48 frames' cameras spread over the shot
      And a finding's spots come from the lint: a z-fight's shared patches (core/zfight `spots`, each with the way
        its faces look and its area, the largest 32), a clip's seam, a gap's foot all round the part's base at the
        surface's height (drawn in 15% from its box's corners) and its nearest point
      And a spot shows on a frame when it is inside the frame, in front, nearer than the fog's far edge, facing the
        camera (a z-fight's faces) and no triangle of any part lies between it and the eye (3 mm off it first)

    @done
    Scenario: NT2. Size on screen, not in the world
      Then a gap's or a depth's metres are turned into pixels at the depth it shows (focal x height / 2 / depth), and
        a z-fight's patches into the square root of the pixels they cover, summed over the spots that show
      And a 4 mm gap at 1.2 m is a fault and the same gap at 5 m is less sure (systems/notice tests.rs)

    @done
    Scenario: NT3. The prior, written down
      Then before any verdict, a finding no camera sees scores 0.05, one seen on every frame at 3 px about 0.9;
        seated parts, a room's shell meeting itself, doubled faces inside one model and soft things weigh less, and
        a thing with weight in the air weighs more at any size
      And 0.5 or more is a fault: listed as FAULT, and `faults` exits 1 on any, as `lint` does on its errors
      And seen findings under 0.5 are listed as "maybe"; findings no camera sees are counted, not listed

  Rule: Learning from verdicts (built: systems/notice labels.rs, model.rs)

    @done
    Scenario: NT4. Marked real or fine
      Given a finding's key, printed after its line (`floats:r106_socks|r106_carpet`)
      Then `--real KEY` or `--fine KEY` (each may repeat) keeps a verdict in the project's review/faults.labels.jsonl
        with the finding's features and words as they were, so training never re-runs a scene

    @done
    Scenario: NT5. A fix is a verdict
      Then each run keeps its findings in review/faults.last.json per shot, and a finding the last run said that is
        gone while both its parts are still in the scene is kept as real (by "fixed"): someone moved a part for it

    @done
    Scenario: NT6. Training
      Given `raea scene faults train [FOLDER]`
      Then every review/faults.labels.jsonl under FOLDER (4 folders deep) is read, the newest verdict on each finding
        winning, and the model fitted: each weight held toward its prior and each word's toward nothing, so a few
        verdicts nudge it and many move it; it says how many verdicts the prior and the fitted judge agree with
      And the model is kept at raea's models folder notice/faults.json, which every run after loads
        (RAEA_NOTICE_MODEL names another file, for a trial fit kept apart)
      And three maps in the air marked fine and three mugs marked real teach it that an office's map in the air is
        fine and a mug in the air is not (tests.rs)

    Scenario: NT7. Measured on room 106 and the office (2026-11-27)
      Then see "Results" below, filled in from the runs

    @done
    Scenario: NT8. Faults of known size
      Given `raea scene faults EDIT.tsx --seed N`
      Then N props that rest as they should are each moved once (sunk 5-40 mm, lifted 2-30 mm, or lifted 8-30 cm into
        the air), the lint run again and the planted finding judged; it says how many the lint found, and how many the
        judge calls faults among those plain to see (2 px or more), those seen smaller, and those no camera sees
      And nothing is written: a planted fault's truth is its size, which the judge already reads
      And faults are planted only in props a camera of the shot sees (the top of the prop's box in view on some frame):
        on shot-window no resting prop is in view, so it plants none and says so

    @done
    Scenario: NT8a. Lifted against a wall, found by what it is
      Given NT8 on shot-in, where `r106_lamp_b` lifted 7 mm to 27 cm read as mounted on the wall it touches (6 of 6
        lifts missed: the lint's mount test can't tell a lamp that stands from a sconce that hangs)
      Then the lint gives a mounted part's gap to what's under it (`gap`, `under`), and a mounted part more than 3 mm over
        it is a candidate whose size counts for nothing on screen (a picture hangs a metre up)
      And two features weigh it: mounted (prior -1.5) and mounted while named as a thing that stands (lamp, phone, cup,
        mug, glass, bottle, book, vase, plant, chair, table, clock, box, bag, case: prior +4.0)
      And a lamp lifted 27 cm against the wall scores 0.88 and a picture 1.2 m up scores 0.12 (tests.rs); verdicts move
        the words further ("mounted:sconce" fine)

    Scenario: NT9. A render judges the lint's other faults at its end (@done 2026-11-27)
      Given a render's end checks (runtime/endchecks), which already follow parts clipping each other through every
        frame with the clipping check's own sight test
      Then the first frame's parts are linted but for clips (raea_sys_contact::lint_but_clips) and each floating, sunk,
        lifted or doubled-face finding judged through the render's own cameras (up to 48), and only the likely faults
        said, as warnings, with the chance and how large they show
      And RAEA_FAULTS_CHECK=0 leaves it out
      Measured: halcyon shot-bed, a 640x360 still of frame 30: the same one fault `raea scene faults` says there
        (r106_small_kit's doubled faces, 0.93, 6.3 px). It first added 30.6 s, nearly all the lint's older `touching`
        test (every axis-aligned ray against every nearby triangle); its rays now skip what their line can't meet (the
        part's box, then each side's candidate triangles once), the lint's output the same on the same scene (60 of 60
        findings, old binary against new), and the render's judged check takes 8.5 s, the lint 7.7 of it

    Scenario: NT10. Faults that only show in motion (@done 2026-11-27, raea-sys-motionfaults)
      Given a clip: the skeleton's joints, fps, and each frame's root and turns (and what the hand holds, if anything)
      When `raea scene faults --clip CLIP.json|FOLDER` holds every frame to what a body does
      Then it says, each once per stretch of frames with its worst frame and size:
        | check   | what                                                                                  |
        | buckle  | a standing knee that gives (folds or snaps straight) 12° or more and back in 2 frames |
        | skate   | a standing foot drifting 8 cm from where it stood down, or gliding along the ground    |
        | limit   | a joint 10° or more past raea-sys-body's anatomical range                             |
        | finger  | a finger joint bent back, sideways or twisted 8° or more past its range (fingers.rs)  |
        | jolt    | a joint's turn changing 25°/frame² or more (at 30 fps), the root's 80 mm/frame²       |
        | through | a finger, the thumb or the palm more than 4 mm inside what the hand holds             |
      And the lines sit just above what clean capture does: 107 ACCAD takes retargeted onto the flannel body (12,472
        frames of walks, runs, turns, crouches, lifts), whose sharpest standing knee give is 9.4°, furthest standing
        foot drift 10.5 cm, worst jolt 34°/frame² but for a retarget's 168° forearm flip
      And `--seed N` plants N of each kind in every clip as an animation tool gets it wrong (plant.rs) and counts what's
        caught (results below)
      And it learns: each finding's key is its check and joint role (skate:foot_l); `--fine KEY` raises that key's
        line to just above the finding's size and `--real KEY` lowers it, kept in raea's models folder
        (notice/motion.json; verdicts.rs)
      And `--motion` reads them from a composition itself (apps/scene/src/chars.rs): each <Character>'s joint parts
        give every frame's pose exactly (rest frames are the world's), and each finger bone is tested as a segment
        against the scene's other parts' triangles
      Measured: projects/sheet3d compositions/take.tsx, teal over 1,470 frames: 268 findings, most fingers "bent back".
        At frame 1391 (the hand model driven to 2.5 on its first axis) the render shows the right hand's fingers kinked
        and knotted: real. A pinky 20-25° back through much of the take is unconfirmed at the shot's distance, and
        values hovering at a line split one stretch into many; verdicts (--fine finger:pinky_02_r) are for that
      And a grip check: while two or more fingertips rest on a surface, a finger or thumb tip 3 cm or more off any
        surface hasn't closed on what the hand holds
      Measured on a real fault: projects/gambit fp-lab-ladder, fixed in 68a505a ("the thumb not wrapping round what the
        hand holds"). Before the fix, on the grab posts (frames 155-273), thumb and index grip findings on both hands at
        51-54 and 42-46 mm (the commit measured 3.7 and 4.1 cm); after it, none there (thumb 22 mm at most, closed over
        the fingers). Renders agree: a loose claw beside the post, then fingers round it. The rung stretches (25-155),
        untouched by the fix, are flagged in both: from across the palm (fp-lab-ladder-wrap-r, frames 100 and 140) the
        thumb points straight up past the rung, not round it, the fault 68a505a fixed on the posts, so real; the index
        looks hooked over the rung where the check measures 41 mm, so it stays unconfirmed. Through findings came up only once every part counted (a mesh's place is often
        in its vertices, its transform at the origin)
      The grip rule is raea-sys-motionfaults grip::open and the distance raea-sys-notice Scene::reach, both tested
        (the ladder's frame 200 before and after the fix among them)
      And a fix teaches it: each `--motion` run keeps its findings (review/motion.last/<shot>.json), and one the last
        run reported that's gone now, the character and its frames the same, is kept as a real verdict at its size
        (raea-sys-motionfaults verdicts::fixed, tested). Run before and at 68a505a, the ladder lab's fix kept 29: the
        thumb and index left off the posts (43-54 mm), fingers through them, the index knuckle bent 35°; a rerun keeps 0
      And the pinky, looked at close (a scratch copy of take.tsx with its hand camera on pinky_02_r, frames 448 and
        1077): bent back 20-25° it reads relaxed, round the cup, so finger:pinky_02_l/r fine at 15 past the range; frame
        1391's 34°, in the hand that knots, still stands
      Still open: the skin against what the hand holds, not bone segments; stretches that hover at a line merged

    Scenario: NT12. A vision model given the scene's context (@done 2026-11-27, apps/scene/src/ask.rs)
      When `raea scene faults EDIT.tsx --composition ID --ask N`
      Then each of the N likeliest faults is rendered on the frame it shows largest on, ringed (its spots' places on
        that camera, raea-sys-notice's sight), and `raea ask` (clef-omni, about $0.0001 a question) asked whether it's
        meant or a mistake, told the part, what it's against and what the geometry measured
      And an answer 0.7 sure or more is kept as a verdict, `by: "ask"`; a person's verdict on the same finding outranks
        it whatever their order (labels.rs, tested)
      Measured on room 106 (shot-window, -tv, -case, -in; 16 asked): sure and plausible on doubled faces (0.92-0.95),
        the floor clothes through each other (0.74-0.77), the floating sun hat (0.72), the hanging rail (0.88); unsure
        (0.52-0.68, not kept) on chair and table feet in carpet pile and a leg through a strap; and sure the draped map
        is a mistake (0.89), most likely led by the lint's own words ("in the air, touching nothing"), where a person's
        --fine is what settles it. Asked of the hat's clip with no context it said meant (0.59), with it mistake (0.72):
        the context moves the answer, for better where the geometry is right

    Scenario: NT11. A motion critic of our own (@done 2026-11-27, raea-sys-motionfaults critic.rs)
      Given every motion verdict as an example: a fix that took a finding away (`fixed`), a look at the render
        (`--real`/`--fine`, `--by claude`), never a planted fault (it would learn the rules back)
      When `raea scene faults train` fits it: a logistic model over a finding's size against its check's scale and the
        words of what it is (its check, its joint's family, its key), the frames it lasts held at its prior for now
      Then a motion finding is said when a verdict called its key real at its size, or the verdicts' lines let it
        stand and the critic scores it 0.5 or more
      Measured (11-27): 50 examples on 22 keys, 37 real (29 from the ladder lab's fix, 9 rung thumbs and the knotted
        hand looked at) and 13 fine (the pinky's middle joint bent back 20-25°, both hands): the prior agreed with 37,
        the fitted critic with 49, and with 50 fitted each time without the key asked about. What it learns carries:
        the pinky's family word holds back small bends on joints never judged (tested). And it over-learns: the fine
        pinky bends pulled the 34° pinky in frame 1391's knotted hand under 0.5, so a verdict on the finding's own
        key at its size outranks it (tested); the frames weight had learned that long findings were fine only because
        the fine bends ran long, so it waits for far more verdicts

  Results (the first verdicts both ways, 2026-11-27, each from a look at its ringed render): the draped map, chair
    and table feet 12 mm into the carpet, a chair leg over a bag strap, and the AC, curtain rod and sheers mounted on
    their walls are fine; the rail, cut off at its frame's edge, has none. With 9 vision-model rows and 2 fixes: 18,
    10 real and 8 fine, on 15 findings; the prior agreed with 13, the fitted judge with 17, and with 15 fitted each
    time without the finding asked about (held out; `train` reports it).
    The first fit, on 15 verdicts all real, had raised every weight toward "fault" (one-way verdicts carry no line), so
    verdicts all one way now teach only the words (model.rs, tested) and one already scored 0.9 its way stops teaching.
    The vision model called the draped map a mistake (0.89), led by the lint's "in the air, touching nothing"
    Then two more scenes (each call from a look at its render): halcyon's office (officelab office-counter: the desk
    kit's doubled faces real, two brochures in their rack fine) and five-to-a-corner's voxel kit (its 240 m ground plane
    "in the air" over a hidden plinth, fine). 22 verdicts on 18 findings from 2 projects, 11 real and 11 fine: the prior
    agreed with 16, the fitted judge with 21, and with 19 fitted each time without the finding asked about.
    Two scenes it couldn't judge: the motel's whole exterior block (motel.tsx block-wide) made no progress in 8 minutes,
    and a plain render of that view ran past 8 minutes too: the time is the block's own shapes being built
    (raea_core_shape, sampled), then the lint's rest test, not the judge; anchor-tenant's tvroom throws before its first frame
    Then six of gambit's interiors (drugstore, baker, grocer, butcher, bank, department store), each likely fault ringed
    on its render (`--ask N --dry`) and called from a look: 41 verdicts, 3 real (the grocer's till and coffee mill 30 mm
    over the counter, which show a dark slot under them; the drugstore's scale jammed into the till) and 38 fine (tills
    and cake cases 10 mm up, which read as seated at 3.4 m; a prop's own parts pressed into each other, like a barrel's
    lid, a sign's plate, a desk's top or meat on its tray; hanging lamps "in the air" on their rods; a dress form on its
    pole). The judge as it stood (22 verdicts, none from gambit) had called nearly all 41 faults, about 2 right: what
    it had learned from a motel didn't carry to a Berlin shop. Refitted on all 63 (14 real, 49 fine, 3 projects, 13
    shots), with each gambit shop left out and then judged: 34 of 41 right; every shot held out in turn, as `train`
    now reports it: 51 of 63 (the prior: 18). What it still gets wrong: floats by size (10 mm fine, 30 mm real, a 4 mm hat real;
    seven verdicts don't fix a line, and the word "till" learned "fine" from the tills' shared faces), and the
    drugstore's scale, whose seam is truly hidden (it enters the till's far face) though the jam shows. Tried in the
    replay and not kept, none beating the fit as it stands by more than a verdict: the gap alone for floats, sunk and
    clips; "a prop's own parts" from the words of both names; naming prefixes ("prop") dropped from the words.
    Motion on gambit's fp labs (takedown, sneak, crowd street, 11-27): 82-118 findings a shot. The four crowd walkers
    read cleanly (a wrist 14° past, knees 11-13°). The fp character's shins read 136-165° past their range, always
    as flex about 74° with a twist near 180°, alternating legs in step with its crouch walk, and each time its foot
    reads the opposite roll: a roll the solve puts on the shin and takes back at the foot. Rendered side and front,
    its knees bend forward and nothing shows. Not recorded as verdicts: a line or a critic example on limit:calf at
    that size would hide a knee broken backward on every other character. Fixed (legs.rs settled): a roll of 15° or
    more about a joint's own bone moves to its child when the two are then less past their ranges together; it moves
    no joint's place, and a roll nothing takes back stays (tested both ways). Only where the joint's other children
    sit on the bone's own line (a shin's twist joints): the first cut moved a hand's roll onto one finger, which moves
    the others and has no limits to show it, hid 77 of the crowd's wrists, and the fix-to-verdict path then kept every
    finding the change hid (44 shins and feet, 77 wrists) as a real fix. Those rows are removed, and a fix is now only
    read between runs of the same checks (motionfaults CHECKS, kept in motion.last). Limit findings: takedown 34 ->
    14, sneak 21 -> 6, the crowd's 79 unchanged, every hand finding kept; run twice, 0 fixes either time. The crowd's
    wrists 14° past (a 29° twist on 120 px walkers) are fine up to 15 (by claude): the critic's first fine examples
    off the pinky, 107 on 24 keys, 106 right with each key held out; the takedown's 126-138° wrists still stand. What's left can't be judged from these cameras:
    the takedown's knife wrist hidden behind the collar, the sentry's knees under his greatcoat as he falls.

  Results (NT10, 2026-11-27: 107 ACCAD takes retargeted onto projects/sheet3d's flannel body, 12,472 frames):
    - Clean capture: 84 of 107 takes have no finding. Of the 23 flagged, the limits and jolts are mostly the retarget's
      own errors a viewer would see (a forearm twisted 168° in a frame, toes bent 50° back, a hand bent 74° sideways);
      the skates are feet dragged in crouches and a 6 s squat's slow drift, and 6 glides where an actor slides a foot
      (getting up from lying, a turn): arguable, the place verdicts would settle.
    - Planted, 2 of each kind in every take (1,051): through 214/214 (from 6 mm in), finger 214/214 (from 35°), jolt
      214/214 (from 20°), skate 103/103 (from 10 cm), limit 205/214 (every one past the 10° line; the 9 missed were
      8-10° past), buckle 89/92 (from 15°; 3 missed in long squatting stances, 18-22°).
    - First pass before the lines were set from capture: 105 of 107 takes flagged. The causes: a quaternion's sign
      flip read as a 360° jolt, stance from height alone (a running foot near the ground counted as standing), and any
      second knee bend in a stance called a buckle (a walk bends again before toe-off). Each is fixed and tested.

  Results (NT7, the runs of 2026-11-27 on projects/halcyon-motel compositions/interiors.tsx, prior only):
    - Lint errors per room shot 30-31 (every shot alike); likely faults per shot after judging: in 5, bed 1, stand 0,
      case 3, tv 1, window 7, vanity 0, bath 0; office 2, bell 0, keys 0, clerk 2 (the office lints with 0 errors: its
      2 are visible doubled faces inside the counter and the desk kit, which the lint calls warnings).
    - Room 106: 60 distinct findings (31 of them mounted parts with a gap under them, none over 0.12) -> 12 judged a
      fault in some shot. Seen and plausibly real: floor clothes through each other (46 px), the vanity's and the
      suitcase's doubled faces, a chair leg 22 mm through a bag strap, a sun hat 4 mm over the table (3 px). Seen and
      likely fine, for verdicts to teach: the map draped over the dresser ("air"), chair and table feet 12 mm into the
      carpet ("seated").
    - NT8 on shot-in, 16 planted: the lint found 16 (after NT8a; 10 before it); judged faults 9/9 plain to see,
      6/6 seen under 2 px, 0/1 hidden (a 7 mm lamp lift whose spots sit inside its own base: 0.38).
    - The loop on live data: another session's edit took the magazine's 12 mm float away between runs; it was kept as
      fixed (real) in the two shots that show it, and train moved "floats:magazine" and the bed's words +0.05.
      The first rule also kept it for shots where it was hidden and for gaps that became mounts; both now ruled out.
    - Cost: a judged shot takes about 45 s on the room (stepping the shot and the lint; the judge itself is
      milliseconds); --seed relints once per planted fault (about 30 s each).
