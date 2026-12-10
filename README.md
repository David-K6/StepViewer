# StepViewer

A lightweight STEP / IGES / BREP / **SolidWorks (SLDPRT, SLDASM)** / **Parasolid (X_T)** / **URDF robot** / STL / OBJ viewer. It runs from a single executable: `dist\StepViewer.exe`. Robot joints can be moved, and agents such as Claude Code can drive the viewer over [MCP](#automation-over-mcp-claude-code-and-other-agents).

## Running it

- Double-click `dist\StepViewer.exe`. The viewer opens in a frameless Edge (or Chrome) app window. No installation is needed and it works fully offline.
- `StepViewer.exe a.step b.SLDASM robot.urdf` opens each file in its own tab.
- "+ 열기" (Ctrl+O) shows the Windows open dialog. Several files can be picked at once; files referenced by an assembly or URDF (its parts / meshes) are read from next to it, so picking the `.SLDASM` or `.urdf` alone is enough. Part or mesh files picked together with an assembly or URDF only serve as its references (no tab of their own), like files dropped together; files passed on the command line or opened from Explorer each get a tab.
- If StepViewer is already running, launching it again opens the new files as tabs in the existing window instead of starting a second copy.
- To open `.step`, `.sldprt`, `.sldasm`, `.x_t`, `.urdf` or `.stl` files by double-clicking them, set StepViewer.exe as the default app for that file type in Windows' "Open with" dialog.
- StepViewer quits automatically once the last viewer window is closed. The log is written to `%TEMP%\StepViewer.log`.
- **Updates:** "업데이트 확인" (top right) compares the running version with the latest GitHub release. If a newer one exists, "업데이트" downloads it, replaces `StepViewer.exe` in place and restarts (open files are closed; the window reloads itself). The exe's folder must be writable; otherwise download it from the releases page. Versions before 0.0.4 have no updater, so install 0.0.4 once by hand.

## Web version

The same viewer runs in the browser at **https://david-k6.github.io/StepViewer/** with nothing to install. Files are parsed inside the browser and are never uploaded; parsed models are cached in the browser (IndexedDB).

- Open files with the 열기 button, Ctrl+O or drag and drop. For a SolidWorks assembly, select (or drop) the `.SLDASM` together with its part files, because a web page cannot read the files next to it. The same goes for a `.urdf` and its mesh files.
- Not available on the web: opening files by double-click / "Open with", and the in-app updater (the web version is always the latest release). The "데스크톱 앱 받기" button links to the exe.
- On phones (narrower than 820 px, or landscape under 520 px tall) the layout changes: ☰ opens the model tree as a drawer, ⋮ holds quality / update / help, the tools sit in one scrollable row at the bottom and panels become sheets (tap a sheet's title to fold it). One finger rotates, two fingers zoom and pan, a tap selects (tap a selected part again to pick a face, edge or vertex) and a long press opens the menu (hide, rotation center, normal view, DXF).
- It is published by `.github/workflows/pages.yml` on every push to `main` that touches the app (or run it by hand from the Actions tab).

## Features

| Feature | How to use it |
|---|---|
| Multiple files as tabs | Drag and drop files, use "+ 열기" (Open) or Ctrl+O. Switch tabs with Ctrl+Tab and close one with Ctrl+W. |
| Rotate / pan / zoom | Left drag rotates freely (no limit at the poles, the model can be turned over). Right or middle drag (or Shift+left drag) pans. The wheel zooms toward the cursor. Double-click sets the rotation center. The world origin is marked with small X/Y/Z arms (toggle with O). |
| Views | Fit (F), isometric (0), front (1), right (3), top (7). Hold Ctrl for the opposite side. P toggles perspective/orthographic. |
| Selecting parts | Click a part in the view or a row in the model tree (an assembly row takes all of its parts). Ctrl+click adds or removes one. In the tree, Shift+click selects every row from the last one clicked to this one, Ctrl+Shift+click adds them to the selection. Ctrl+A selects everything shown. |
| Show / hide parts | Click the eye icon in the tree, H (hide the selection), I (isolate the selection), Shift+H (show everything). Right-click a part or a tree row for a menu: hide the selection, hide everything else (the camera stays put), show all. |
| Transparency | Per part: select it and use the transparency slider. Whole model: the "전체 투명도" (overall transparency) slider. |
| Section view | X opens the panel. Each of the X, Y and Z planes can be turned on and moved separately (slider, number, or left-drag the blue plane in the view while the panel is open), and you can also define a plane by picking a face. Cut faces are filled solid (stencil caps) and part boundaries on them are drawn as lines. |
| Measurement | Distance (D), angle (A), radius/diameter (R: click a round edge or a cylindrical / partial cylindrical face, or pick 3 points), face area and normal (G). Snaps to vertices and edges; hold Shift to turn snapping off. Shift+C clears all measurements and the selection. |
| Pick faces / edges / vertices | Click a selected part again to pick the face, edge or vertex under the cursor (click it again to release it). One pick shows its data: face area and plane normal or cylinder radius, edge length and line direction or arc radius, vertex coordinates. A second pick (on the same part, or on another part selected with Ctrl+click) shows the shortest distance with ΔX/ΔY/ΔZ, the angle between planes or lines, the distance between parallel planes, lines or cylinder axes and between circle centers. "측정에 추가" keeps it in the measurement list; Esc releases the picks. |
| Add parts to an open file | "부품 추가" (next to "+ 열기"; on phones under ⋮) or the right-click menu adds the parts of other files (STEP, IGES, BREP, STL, OBJ, X_T, SLDPRT/SLDASM) to the open tab. Once loaded, the origin of the added file follows the cursor, with the parts at 50 % opacity: over the model it sits on the point under the cursor (snapping to vertices and edges), elsewhere on the plane facing the view through its centre. A click puts it there (on a touch screen: a tap); the parts become opaque, selected and ready to move. Esc cancels the add. Each added file becomes a node at the end of the tree. A URDF robot cannot be added (open it as its own tab). While it loads, the tab shows a spinner; closing the tab cancels it. |
| Move / rotate parts | M (or ✥ 이동 in the toolbar, or "이동·회전 (배치)" in the right-click menu) moves the selection. Drag a selected part: it follows the pointer in the plane facing the view. Or drag the handles: arrows move along X/Y/Z, squares in a plane, the centre in the view plane; "회전" switches to rings that turn about X/Y/Z; a ring catches on whole 5° steps of the turn when within ±0.5°, and the angle turned shows next to the pointer. The placement panel takes exact values: X, Y, Z in mm and roll, pitch, yaw in degrees (fixed axes X → Y → Z, about the centre of the selection), relative to where the parts were loaded. "원위치" puts them back. Several selected parts move together, and the files added in one go are selected together. Measurement, sections, face picks and DXF export use the moved geometry; measurements and picks made on a part are removed when it moves (a drag that ends where it started, or a pose that leaves its geometry the same, keeps them). On a touch screen one finger drags (a second finger is ignored until it lifts) and a long press still opens the menu. Links of a URDF robot move with their joints, not here. Positions are not saved to a file. See [precision limits](#placing-parts-precision-limits). |
| Undo / redo | Ctrl+Z undoes, Ctrl+Shift+Z (or Ctrl+Y) redoes, up to 10 steps per tab: placing parts (drags, rings, values, 원위치), adding parts, hiding and showing, part color and opacity, measurements added or deleted, URDF joints, and exploded-view steps (not its time). A drag, or one slider or color drag, is one step. The view, the selection, sections and the tool are not undone. |
| Robot joints (URDF) | J opens the joint panel: a slider and number box per joint (deg / mm) within the URDF limits, "한계 무시" to lift them, "초기화" for the start pose. Hover a row to see its axis; click a joint name to select what it moves. See [URDF robots](#urdf-robots-and-stl--obj). |
| Exploded view | B (or ⇕ 분해 in the toolbar) opens the exploded-view panel. Select parts (in the tree, picking an assembly takes all of it) and press "＋ 선택": they become one step that moves them together in a straight line. Each step has a direction (±X/±Y/±Z or any vector, world coordinates), a distance in mm (negative: the other way), a start and a duration in seconds; a new step starts when the ones before end and goes up by the height of its parts. A part in several steps moves by their sum. ▶ plays (eased in and out), the slider goes to any time, ⏮ / ⏭ show it assembled / fully exploded; ⟳ gives a step the current selection, a click on its name selects its parts. It is only a view: the geometry, placements and measurements stay as they are, and the plan is undoable (Ctrl+Z). While the model is exploded, tools that read the geometry are off - measuring, face / edge / point picks, moving and adding parts, sections - and measurements are hidden; a section that is on keeps the model assembled. The plan is not saved to a file. The plan is checked for collisions as you edit it (⚠ on a step that runs a part into another), 🧭 shows which ways a step's parts can go free, and "🪄 자동" finds a disassembly order and makes the plan of it. "🎬 영상" saves it as an MP4. Automation: `get_tree`, `set_explode_plan`, `set_explode_time`, `auto_explode_plan`, `check_explode_plan`, `suggest_explode_directions`, `export_video`. See [exploded view](#exploded-view-분해도). |
| Face actions | Right-click a picked face: "면에 수직으로 보기" turns the view to look straight at it. For a plane, "DXF로 내보내기…" writes the face outline seen from its front (LINE / ARC / CIRCLE, holes included) in mm, cm, m, µm, inch or ft to the folder and file name you choose. In the web version the browser's save dialog is used. |

## Placing parts: precision limits

Placement works in double precision and the geometry is drawn in float32, as in other viewers. At ordinary sizes (parts from µm to tens of m, within a few km of the origin) moves, rotations, measurements and sections are exact to well below a µm. These cases are known limits:

- **Very large coordinates.** Far from the origin float32 holds fewer digits: at 1 km a vertex is stored to about 0.06 mm, at 1,000 km to about 60 mm. Picking, snapping and the depth order of surfaces closer than that are rounded accordingly. A part whose placement holds a translation of about 10^12 mm (for example one loaded 10^12 mm away and moved back) rounds every separate move at that magnitude, so many separate moves can add up to a few µm.
- **Very large scenes.** One depth buffer covers what is shown: visible content spanning more than about 100,000 times its smallest gap (a 1 km part next to plates 0.01 mm apart) can draw a rear face in front.
- **Rings seen exactly edge-on.** A rotation ring seen within about 3° of its own plane is drawn as a thin line and followed along that line. Where the line folds back on itself one pixel lies on both sides, so the turn may go either way there. Pressing without moving, a pixel of jitter and an exact retrace still end unturned.
- **Section handles at rounding distance.** A face less than one float32 step from a section plane is treated as lying on it (the plane's handle can take the press).
- **Measurements after tiny moves.** A move smaller than the rounding of the part's own coordinates (about 10^-12 of its size) keeps its measurements and picks.

## Exploded view (분해도)

An exploded view pulls groups of parts apart along straight lines, step by step, and plays it as an animation.

**Making one**

1. Press B (or ⇕ 분해 in the toolbar). The panel opens at the bottom left.
2. Select the parts that move together. Click an assembly in the model tree to take all of its parts (for example a whole circuit board), or Ctrl+click parts in the view.
3. Press "＋ 선택". The selection becomes a step: by default it goes up (+Z) by its own height plus a margin, for 1 s, starting when the steps before it end.
4. Adjust the step in its row:
   - direction: ±X, ±Y, ±Z, or "사용자" for any vector X / Y / Z (its length does not matter);
   - 거리: distance in mm (negative goes the other way);
   - 시작 / 길이: start time and duration in seconds (at least 0.01 s). Steps may overlap in time.
   - ⟳ gives the step the current selection, ✕ removes it, a click on its name selects its parts.
5. Repeat for the other groups. A part may be in several steps (for example up first, then sideways); it moves by their sum.

**Showing it**

▶ plays from the current time to the end (from the start when it is at the end), ⏸ pauses. The slider shows any moment; ⏮ shows the model assembled, ⏭ fully exploded. Motions ease in and out. The pose depends only on the time, so going back and forth always gives the same picture. Rotating, zooming, selecting parts, hiding and showing work as usual, and "맞추기" fits the exploded parts. Switching tabs pauses the playback.

**What it does not change**

It is only a view: the parts' geometry, their placements (이동), measurements and joints stay as they are. Adding, editing and removing steps are undone with Ctrl+Z like other changes (the time is not). While the model is exploded (any part away from its place):

- measuring, face / edge / point picks, moving and adding parts, and sections are off (⏮ brings them back); a tool picked in another tab turns off when you come back;
- measurements are hidden and come back when it is assembled again;
- if a section is on, the model stays assembled until the section is turned off.

The plan lives with the open tab and is not saved to a file.

**With an agent (MCP)**

`get_tree` lists the model tree with node ids (assemblies with their part count, single parts with their part id); `get_model` gives every part an id (names can repeat, ids cannot). `set_explode_plan` takes the steps by node ids and / or part ids, `axis` or `direction`, `distance_mm`, optional `start_s` and `duration_s`; the whole plan is checked before anything changes. `set_explode_time` shows a time (`time_s`) or `at: "start" | "end"`, and `screenshot` captures it. `check_explode_plan` runs the collision check and returns, per step, the parts it runs into (`with`, the moving parts, `time_s` and the point `at_mm` where it happens, as drawn then); `ok` is true when there is none (`clearance_mm` and `overlap_mm` change the two tolerances). `auto_explode_plan` finds the order and makes it the plan (options: the base by `base_parts` / `base_nodes`, only some `parts` / `nodes`, `unit` "assembly" or "part", `duration_s`, `margin_mm`, `apply: false` to only return it); it returns the order, what came out together, what could not come out and what holds it, and the collision check of the new plan. `suggest_explode_directions` takes a `step` (or `parts` / `nodes`, optionally from `time_s` of the plan) and a `distance_mm` and returns the directions tried, free ones first, with how far each is free and what blocks it. `export_video` saves the plan as an MP4 to an absolute `path` (`width`, `height`, `fps`, `camera` fit / current, `orbit_deg`, `hold_s`, `round_trip`, `overwrite`) and returns the file's size, frames and duration; other commands wait until it is done, and cancelling the call stops it. For example: "Open jig.step and make an exploded view: lift the platform 120 mm, then the flexure 85 mm, then the three sensor boards 40 mm, and show it half way."

**Saving it as a video**

"🎬 영상" in the panel makes an MP4 (H.264) of the plan: it holds the model assembled, explodes it, holds it exploded, and with "다시 조립까지" assembles it again. Choose the size (1280 × 720 up to 3840 × 2160), the frame rate (24 / 30 / 60), the camera - "전체가 보이게 맞춤" fits everything the video shows, "지금 시점 그대로" keeps the view as it is (the video's width / height decide how much shows at the sides) - how many degrees it turns about the model over the video, and how long it holds at the start and the end. Then the folder and file name (an existing file is replaced only after you confirm).

The video is rendered frame by frame at its own size, not recorded from the screen: the window's size, other windows and a slow computer do not change it, and it is usually made faster than it plays (for example 7.5 s of 1920 × 1080 video of an 800-part assembly in under 5 s on a desktop PC). It shows the parts and their edges as they are drawn - colors, transparency, hidden parts - on the viewport's background; selection highlights, measurements, sections, handles and the origin marker are not in it. While it is made the window shows the plan moving and nothing else can be done; Esc (or 취소) stops it and nothing is saved. The view, the plan's time and the selection are as before afterwards. It needs a browser with WebCodecs H.264 encoding (Edge and Chrome; the exe uses Edge). In the web version the browser's save dialog (or a download) saves it.

**Collisions (간섭 검사)**

While the panel is open the plan is checked against the real geometry in the background (again after every change: the plan, which parts are shown, where they are placed). The line under the steps says "✓ 간섭 없음" or how many steps run a part into another; such a step gets ⚠ with the number of parts it hits (hover: their names). ⚠ shows that moment of the plan with the two parts selected; pressed again, the next one.

- Faces that touch where the parts are assembled are fine as long as the motion takes them apart or slides them along each other: a part lifting off a plate, sliding on it, a shaft leaving its bore, a pin passing a hole of the same size. A part pushed into another, or one that runs into a part on its way (also a thin one: nothing is skipped between frames), is a collision. Coming to rest against another part at the end of a move is not.
- It compares the parts as they move relative to each other, so a part may get out of the way in time (or not): steps that overlap in time are checked as they play.
- Hidden parts take no part (they are not in the picture either). Parts that move together never collide with each other.
- The check works on the triangles the viewer shows: an overlap narrower than about 0.1 % of the model's size (the tessellation's error, seen along the motion; for small or thin parts at most a tenth of the thinner part's smallest size) is ignored, and faces closer than 0.01 mm touch. Threads modeled as real helical geometry hold a bolt in its nut (as they would); cosmetic threads do not. A part that already overlaps another where they are assembled is only reported where their surfaces meet. Faces of open surfaces (no inside and outside) are judged by their normals.

🧭 on a step tries which ways its parts can go for the step's distance, from where they are when the step starts: ±X, ±Y, ±Z, the axes of their round faces (bolts, shafts, holes, bearings - up to three that are not along X, Y or Z) and the step's own direction. Each shows ✓ (free) or ✗ with the part it hits first and after how many mm; the free ones come first. Click one to give the step that direction.

**Finding the order automatically (자동 분해 순서)**

"🪄 자동" makes the plan for you. The model comes apart in units - the sub-assemblies and parts right below the top of the model tree (a circuit board stays one piece) - one after another:

1. One unit stays: the selected parts if any are selected, else the largest unit (the base).
2. Each unit left tries the six axes and the axes of its round faces (bolts, shafts, bearings). A direction counts when the unit gets past what is in its way without running into anything: the units still in place, the base, and the units already taken out, where they were put.
3. Of the units that can come out, the one with the shortest way out comes first; going up (+Z) is preferred, then sideways, then down. It moves a margin (6 % of the model's size) past the rest, and farther when units behind it will come out the same way later, so that they do not end up against each other.
4. Then everything is looked at again: taking one unit out often frees the next.
5. A unit held only by units already taken out, where they were put, is not stuck: those are pushed on farther along the way they went (their step gets longer, checked like any move) to make room.
6. Units that hold each other (a part with a post in another's hole, under something fixed) come out together; after the rest, each such group is taken apart where it was put (its biggest unit stays, the others come off it). A sub-assembly that cannot come out in one piece - a bracket bolted through the base plate, its nuts underneath - is taken apart one level down the tree. What still cannot come out is listed (빼낼 수 없음) with what holds it.

A big model takes a while: a 172-part hand (most parts at the top of the tree, many screws touching what they go through) takes a few minutes.

The steps follow each other, 1 s each, and the plan replaces the one there was (Ctrl+Z brings that back); it is then checked for collisions like any other plan. While it is searched the button reads "■ 중지" (press it to stop), and a bar with a line under the plan shows how far the current round is and what it is doing: which unit of the round it is looking at, which way (or that it pushes units already out on, or takes a group that came out together apart), and how long it has taken. It is a starting point: change directions, distances, times or the grouping afterwards as you like.

It knows only straight moves and the geometry: a screw that has to be turned out, a snap fit that has to bend, glue and press fits are not understood (a bolt with modeled threads stays in its nut; one with cosmetic threads slides out).

**Not (yet) included:** rotating or screwing motions, and moves that are not straight lines.

## Parasolid files (X_T)

Text transmit files (`.x_t`, `.xmt_txt`) from current Onshape, SolidWorks, NX and other Parasolid-based systems open directly. The binary form (`.x_b`) is not supported.

- The B-rep (planes, cylinders, cones, spheres, tori, B-spline and swept surfaces; lines, circles, ellipses, B-spline curves) is converted to STEP in the worker and tessellated by OpenCascade like a STEP file. Edges stored only as surface-parametric or intersection curves are approximated to within 1 µm.
- Each Parasolid body becomes a part. Names and colors come from the file's attributes; `part__body` and `a/b/c` body names become the tree.
- Checked against STEP exports of the same parts: face count, surface area and bounding box are identical. A 24 MB, 621-body Onshape assembly opens in about 15 s (then from the cache), and every solid in it tessellates closed.
- Not supported yet: blend (rolling-ball) and spun surfaces; faces on them are skipped with a warning.

## URDF robots (and STL / OBJ)

A `.urdf` opens as a robot whose joints can be moved.

- **Meshes:** STL (binary or ASCII) and OBJ visuals, plus `box`, `cylinder`, `sphere` and `capsule` shapes. Mesh `scale`, visual origins and `<material>` colors (alpha = transparency) are applied; units are converted from meters to mm. Collision geometry is not shown.
- **Finding the mesh files:** only files below the URDF's parent folder are read (the ROS layout `<pkg>/urdf/x.urdf` + `<pkg>/meshes/`). A `package://my_robot_description/meshes/base.stl` reference is resolved against the folder named like the package first, a relative path (`../meshes/base.stl`) against the URDF's folder; failing that, the bare file name is looked up next to the URDF and in `meshes/` folders. Names must match exactly. In the desktop app the 열기 button (and Ctrl+O) shows the Windows open dialog, so picking the `.urdf` alone is enough; mesh files picked together with it are used too (also from other folders; same-named ones are told apart by their package path). Dropping a file gives no folder, so drop the URDF together with its meshes. In the web version select (or drop) the URDF together with its mesh files; they are matched by file name. Missing meshes are listed in a warning and the rest of the robot still opens.
- **Joints panel** (⟲ 관절, key J): one slider and number box per movable joint (revolute and continuous in degrees, prismatic in mm), in URDF order. Sliders stop at the URDF limits; "한계 무시" lifts them. `<mimic>` joints follow their master (and stop at their own limits) and are shown greyed out. A joint with `lower` = `upper` stays locked at that value. "초기화" returns to the start pose: every joint at 0, or at the nearest limit when 0 is outside its limits. Hovering a row draws that joint's axis; clicking its name selects everything the joint moves.
- **Model tree** = kinematic tree (link inside its parent link). Measurement, sections, picking faces/edges and DXF work on the current pose. Picked faces/edges and measurements of a link that moves are removed (a joint value that leaves the link where it was, such as a full turn, keeps them).
- Mesh triangles are split into faces (planar regions, and smooth regions bounded by edges sharper than 30°), which also gives the CAD edges and smooth shading.
- Not supported: `.xacro` (run `xacro` first), COLLADA (`.dae`) meshes, `floating` / `planar` joints (shown fixed), closed kinematic loops.
- A `.obj` file opened on its own becomes a single part, its numbers taken as mm. For a `.stl` file see [STL files](#stl-files).
- STL meshes are parsed by the same reader as standalone STL files, so damaged ones (truncated, incomplete facets, NaN coordinates) are skipped with a warning instead of shown half-read.

## STL files

- Binary and ASCII STL open directly. An ASCII file with several `solid … endsolid` blocks gives one part per block, named after the block; a binary file is one part named after the file.
- Binary files whose 80-byte header starts with `solid` (SolidWorks and others write that) and binary files with bytes after the last triangle are recognised as binary. Truncated files, facets without exactly 3 vertices and NaN coordinates are reported as errors.
- STL has no units: values are taken as millimeters (what almost every CAD exporter writes).
- STL has no faces or edges either, so StepViewer derives them. Connected triangles whose normals turn by at most 30° across their shared edge form a smooth region. Inside it, a flat patch covering at least a fifth of the region stays a face of its own (a flat side meeting a fillet tangentially, two flat sides at a shallow angle); the rest becomes curved faces. Flat sides and finely faceted curved surfaces (a cylinder or fillet exported with many facets) each become one face, and the borders between faces are drawn as edges. Face, edge and vertex picking, measuring, radius, normal view and DXF export then work as for CAD files.
- Touching coplanar faces merge into one. A curved surface with only a few facets in its region (about 5 or fewer) shows them as flat faces, and a cylinder exported with fewer than 12 facets keeps one face per facet (30° creases). A triangle belongs to a flat patch when its normal is within 0.26° of the patch's (as in 0.0.7), wherever the part is and however finely it is cut up. So a lightly warped face stays one flat face, flat faces meeting at a larger shallow angle stay apart, and a two-triangle face warped by more than 0.26° comes back as two flat faces. A small flat side beside a fillet (under a fifth of the smooth region) merges into the fillet's face, as in 0.0.7.
- Damaged meshes: an edge shared by more than 8 triangles (stacked duplicate facets, for example) joins none of them into a face, and a solid without any triangle area (collinear corners only) is left out. Zero-area triangles (repeated or collinear corners) are left out entirely, as in 0.0.7: they are not drawn, picked, exported to DXF or counted in the bounds, and they do not join the faces around them.
- STL files carry no colors in the standard, so parts are shown in the default gray.

## SolidWorks files (SLDPRT / SLDASM)

No SolidWorks installation is needed. StepViewer reads the display tessellation that SolidWorks stores inside the file, so there is no OpenCascade step and loading is fast (a 28 MB assembly opens in about 1 s).

- **Parts (.SLDPRT):** faces come from the part's display data (`DisplayLists`). Face count and size match a STEP export of the same part (surface area within 0.01%), and measurement, sections and CAD edges work as usual.
- **Assemblies (.SLDASM):** the component tree (positions, rotations, hidden and suppressed states) and the per-component display data are both stored in the assembly, so **the assembly file alone** is enough.
  - Hidden components open hidden and suppressed ones are left out.
  - A component with no display data in the assembly is read from a **part file in the same folder** (Pack and Go's `_date` suffix is recognized) or, for components inserted with 3D Interconnect, from the **original STEP file**. When dragging and dropping, drop the assembly together with its part files.
- Limitations
  - Files saved before SolidWorks 2015 (OLE format) are not supported.
  - Tessellation quality is whatever SolidWorks saved (the quality setting has no effect). Vertices lie on the true surface, so vertex and edge snapping is exact; points in the middle of curved faces can be off by a few tens of µm.
  - Colors: each part shows its SolidWorks appearance color (part-level, or as stored per file in the assembly). Face- and feature-level appearances, textures and transparency are not read, and cosmetic threads are not shown.
  - A part saved without display data (Parasolid geometry only) can't be opened on its own. Inside an assembly it still shows, from the assembly's data.

## Performance

- STEP parsing runs in a Web Worker using OpenCascade WASM, so the UI never freezes while a file loads.
- Each parsed result is cached in IndexedDB, keyed by a SHA-256 hash of the file contents. Reopening a file takes under a second.
- Rendering only happens when something changes. All CAD edges are merged into one draw call, and picking uses a BVH.
- While you rotate or pan, resolution is lowered automatically if frames start to slow down.
- Measured on an AMD Radeon 840M with a 556-part, 440k-triangle assembly: rotation runs at about 60 fps.
- The first parse of a large STEP file is slow: about 55 s for 30 MB and about 75 s for 78 MB. That time is spent inside OCCT's single-threaded read/transfer stage.

## Automation over MCP (Claude Code and other agents)

`StepViewer.exe --mcp` is an [MCP](https://modelcontextprotocol.io) server on stdin/stdout. An agent can open files, read the model, move robot joints, cut sections and look at the result, in the viewer window on this PC: the user sees everything it does, and the joint panel, tree and sections show the same state.

### Connecting

1. Use a StepViewer that has `--mcp` (this version or later). **Close an older StepViewer that is still running**: the MCP server talks to the running instance, and an older one answers "older version without automation".
2. Register it with Claude Code (once, for all projects):
   ```
   claude mcp add stepviewer -s user -- "C:\path\to\StepViewer.exe" --mcp
   claude mcp list          # stepviewer: ... - ✓ Connected
   ```
   Other MCP clients (Claude Desktop, Cursor, ...): command `C:\path\to\StepViewer.exe`, argument `--mcp`, transport stdio. For example in `claude_desktop_config.json`:
   ```json
   { "mcpServers": { "stepviewer": { "command": "C:\\path\\to\\StepViewer.exe", "args": ["--mcp"] } } }
   ```
3. In this repository `.mcp.json` already registers the development version (`node server.js --mcp`, from the working tree; run `npm install` and `npm run vendor` once). Claude Code asks once whether to allow it.

If the viewer is not running, the first tool call starts it and opens its window. Commands go to the viewer window the user used last.

### Examples (what to ask the agent)

- "Open C:\robots\hand\hand.urdf and show me all joints with their limits."
- "Bend index_mcp to 60° and index_pip to 45°, look from the front and take a screenshot."
- "Open part.step, cut it at x = 12 mm and tell me the bounding box of the bracket."
- "Close the hand step by step and check that no finger passes its limit."
- "Make an exploded view of jig.step: lift the cover, then the boards, and show it half way."

A typical sequence: `open_files` → `get_joints` → `set_joints` → `set_view` → `screenshot`. Lengths are in mm and angles in degrees, in the model's world coordinates.

### Tools

| Tool | What it does |
|---|---|
| `viewer_status` | open tabs: parts, triangles, bounding box (mm), robot joints |
| `open_files` | open files by absolute path (all formats the viewer opens); referenced parts / meshes are found next to them; rejected paths are listed |
| `manage_tab` | activate or close a tab (by name or `#index`) |
| `get_model` | parts (id, name, URDF link, visibility, selection, triangles, bounding box where the part is shown now), with a name filter |
| `get_tree` | model tree: nodes with id, name, depth, parent; assemblies with their number of parts, single parts with their part id (`max_depth`, name `filter`) |
| `get_joints` | URDF joints: type, value (deg / mm), URDF limits, usable range, home value, parent / child link, axis, mimic |
| `set_joints` | set several joints at once (`{"index_mcp": 45}`), `reset` to the start pose, `ignore_limits`; values outside the range are clamped and reported; mimic joints follow their master |
| `set_view` | iso / front / back / left / right / top / bottom / fit, optionally fitted to some parts |
| `set_visibility` / `select_parts` | show, hide, show only, show all; select (an empty list clears) |
| `set_section` | section plane normal to x / y / z at a position in mm (flip, caps), or off |
| `get_explode_plan` | the exploded-view plan: steps (part ids, direction, distance, start, duration), its time, whether it is shown exploded |
| `set_explode_plan` | replace the plan: steps by part ids and / or tree node ids, `axis` or `direction`, `distance_mm`, `start_s` (default: after the steps before), `duration_s` (default 1); checked as a whole (nothing changes on an error); `show` exploded (default) / assembled / keep |
| `set_explode_time` | show the plan at `time_s`, or `at` start / end (refused while a section is on) |
| `auto_explode_plan` | find a disassembly order (units right below the top of the tree, or every part; the base stays) and make it the plan: order, units taken out together, units that cannot come out and what holds them, the plan's collision check |
| `check_explode_plan` | collision check of the plan: per step the parts it runs into, when and where; `ok` when there is none (`clearance_mm`, `overlap_mm`) |
| `suggest_explode_directions` | for a `step` (or `parts` / `nodes`) and `distance_mm`: the axes, the axes of round faces and the step's direction, each free or how far until which part blocks it |
| `export_video` | save the plan as an MP4 (H.264) at an absolute `path`: size, frame rate, camera fit / current, orbit, holds, round trip, overwrite |
| `screenshot` | PNG of the 3D view as it is shown (longest side up to 4096 px) |

The tools that work on one tab (`get_model`, `get_tree`, the exploded-view tools, `get_joints`, `set_joints`, `set_view`, `set_visibility`, `select_parts`, `set_section`, `screenshot`) take an optional `tab` (name or `#index`, default: the active tab); `manage_tab` requires it. Arguments are checked against each tool's schema (unknown or misspelt arguments are refused). Cancelling `open_files` closes the tabs it opened, even while they are still loading; changes made by other tools (joints, visibility, section, view) take effect immediately and stay.

### How it works / security

- `--mcp` runs a small MCP server (`mcp.js`, embedded in the exe) that finds the running viewer through `%LOCALAPPDATA%\StepViewer\instance.json` and sends each call to the local server's `/api/rpc`. The server passes it to the viewer window over its event stream; the window runs it and posts the result back.
- The local server only answers requests addressed to `127.0.0.1` / `localhost` (no DNS rebinding), and `/api/rpc` also needs the app's own header, so web pages cannot use it. Files opened over MCP must be absolute paths of supported types that exist.
- Test: `npm run mcptest -- robot.urdf` (with `MCP_EXE=dist/StepViewer.exe` it tests the built exe).

## Development

```
npm install
npm start            # dev server (serves app/ from disk)
npm run build        # dist/StepViewer.exe (Node SEA, GUI subsystem)
npm run smoke -- testfiles/x.stp   # headless Edge test with assertions
npm run swtest -- a.SLDASM --pair p.SLDPRT=p.step   # SolidWorks reader regression test
npm run xttest -- a.x_t --ref a.step                 # Parasolid reader regression test
npm run stltest                                      # STL reader regression test (STEP models round-tripped through STL, URDF meshes)
npm run web          # build/web: static web version (what GitHub Pages serves)
npm run webtest      # headless test of build/web served under /StepViewer/
npm run mobiletest   # phone/tablet layouts and touch gestures (8 screen sizes, headless Edge)
npm run placetest    # adding parts to an open tab and placing them (values, handle and body drags, reset, cancel)
npm run explodetest  # exploded view: plan maths, pose by matrices, edges, picking, fit, locks, undo, playback, MCP commands
npm run videotest    # exploded-view video: MP4 structure, encoding and decoding back, saving (MCP and dialog), cancel, locks
npm run collidetest  # exploded-view collisions and the automatic order: the geometry on made-up shapes (Node), then the panel, 🧭, 🪄 and the MCP commands
npm run urdftest -- robot.urdf   # URDF: loading, forward kinematics vs. an independent computation, joint panel
npm run mcptest -- robot.urdf    # MCP server over stdio driving a headless window (MCP_EXE=dist/StepViewer.exe: the exe)
```

Releasing: set `version` in package.json, build, then create a GitHub release whose tag is exactly that version (e.g. `0.0.4`) with the exe attached as `StepViewer.exe`. The in-app updater relies on both. The web version is republished from `main` automatically.
