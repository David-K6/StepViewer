// MCP server (stdio) for StepViewer: `StepViewer.exe --mcp` (or `node server.js --mcp` in development).
// It finds the running viewer (or starts it), and sends each tool call to the viewer window through the local
// server's automation bridge (/api/rpc). Only Node built-ins: this file is embedded in the single exe.
// Protocol: JSON-RPC 2.0, one message per line on stdin/stdout; nothing else may be written to stdout.
'use strict';
const http = require('node:http');

const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];

const TAB = { type: 'string', description: 'Tab name as listed by viewer_status, or "#<index>". Default: the active tab. A given tab becomes the active one.' };
const PARTS = { type: 'array', items: { type: 'string' }, description: 'Part names (or URDF link names: all parts of the link), as listed by get_model.' };
const TOOLS = [
  {
    name: 'viewer_status',
    description: 'Open tabs in StepViewer (name, part and triangle counts, bounding box in mm, robot joints). Starts the viewer when it is not running.',
    inputSchema: { type: 'object', properties: {} },
    cmd: 'status',
  },
  {
    name: 'open_files',
    description: 'Open CAD files in the viewer: STEP/IGES/BREP, SolidWorks SLDPRT/SLDASM, Parasolid X_T, URDF, STL/OBJ. Absolute paths. Files referenced by an assembly or URDF are found next to it; when given together with it they are only used as its references. Returns the opened tabs and any warnings.',
    inputSchema: { type: 'object', properties: { paths: { type: 'array', items: { type: 'string' }, minItems: 1, description: 'Absolute file paths' } }, required: ['paths'] },
    cmd: 'open', timeout: 1800000,
  },
  {
    name: 'manage_tab',
    description: 'Activate or close a tab.',
    inputSchema: { type: 'object', properties: { tab: TAB, action: { type: 'string', enum: ['activate', 'close'] } }, required: ['tab', 'action'] },
    cmd: 'tab',
  },
  {
    name: 'get_model',
    description: 'Parts of a tab: id, name, URDF link, visibility, selection, triangles and bounding box (mm, world coordinates where the part is shown now, exploded view included).',
    inputSchema: { type: 'object', properties: { tab: TAB, filter: { type: 'string', description: 'Case-insensitive substring of the part or link name' }, limit: { type: 'integer', minimum: 1, maximum: 2000, description: 'Default 200' } } },
    cmd: 'model',
  },
  {
    name: 'get_tree',
    description: 'Model tree of a tab: nodes with id, name, depth and parent id; an assembly node gives the number of parts below it, a single part its part_id. Use node ids to move a whole sub-assembly in set_explode_plan; names can repeat, ids cannot.',
    inputSchema: { type: 'object', properties: { tab: TAB, max_depth: { type: 'integer', minimum: 0, maximum: 64, description: 'Default 3' }, filter: { type: 'string', description: 'Case-insensitive substring of the node name' } } },
    cmd: 'tree',
  },
  {
    name: 'get_explode_plan',
    description: 'The exploded-view plan of a tab: steps (moved part ids, direction, distance mm, start and duration s), its current time and whether the model is shown exploded.',
    inputSchema: { type: 'object', properties: { tab: TAB } },
    cmd: 'explode_get',
  },
  {
    name: 'set_explode_plan',
    description: 'Replace the exploded-view plan (an empty list removes it). Each step moves a rigid group of parts in a straight line: parts by id (get_model) and/or whole sub-assemblies by node id (get_tree), direction as an axis or a vector, distance in mm. A step without start_s begins when the steps before it end; duration_s defaults to 1. A part in several steps moves by their sum. Only a view: the model, measurements and placements do not change. While exploded, measuring, moving parts, sections and adding parts are off. Then check it with screenshot.',
    inputSchema: {
      type: 'object',
      properties: {
        tab: TAB,
        steps: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              parts: { type: 'array', items: { type: 'integer' }, description: 'Part ids (get_model)' },
              nodes: { type: 'array', items: { type: 'integer' }, description: 'Model-tree node ids (get_tree): all parts below' },
              axis: { type: 'string', enum: ['+x', '-x', '+y', '-y', '+z', '-z'], description: 'Direction (default +z)' },
              direction: { type: 'array', items: { type: 'number' }, description: 'Direction vector [x, y, z] instead of axis' },
              distance_mm: { type: 'number', description: 'How far (mm); negative goes the other way' },
              start_s: { type: 'number', minimum: 0 },
              duration_s: { type: 'number', minimum: 0.01, description: 'Seconds (> 0, default 1)' },
              name: { type: 'string', description: 'Label in the panel (default: the sub-assembly or part name)' },
            },
            required: ['distance_mm'],
          },
        },
        show: { type: 'string', enum: ['exploded', 'assembled', 'keep'], description: 'Time to show afterwards: the end (default), 0, or keep the current time' },
      },
      required: ['steps'],
    },
    cmd: 'explode_set',
  },
  {
    name: 'set_explode_time',
    description: 'Show the exploded-view plan at a time: time_s in seconds, or at "start" (assembled) / "end" (fully exploded). Fails while a section is on.',
    inputSchema: { type: 'object', properties: { tab: TAB, time_s: { type: 'number', minimum: 0 }, at: { type: 'string', enum: ['start', 'end'] } } },
    cmd: 'explode_time',
  },
  {
    name: 'check_explode_plan',
    description: 'Check the exploded-view plan for collisions: does a step run a part into another part (straight-line moves, the real geometry, hidden parts ignored)? Faces that only touch or slide along each other are fine (a part lifting off a plate, a shaft leaving its bore); a part pushed into another is reported, per step, with the part it hits, the time and the point (mm, where it is drawn then). Overlaps narrower than overlap_mm (default 0.001 x the model diagonal: tessellation; at most a tenth of the thinner part) are ignored. Returns ok = no collision.',
    inputSchema: { type: 'object', properties: { tab: TAB,
      clearance_mm: { type: 'number', minimum: 0.001, maximum: 10, description: 'Faces closer than this touch (default 0.01, at least 0.001)' },
      overlap_mm: { type: 'number', minimum: 0.0001, maximum: 100, description: 'Ignore overlaps (seen along the motion) narrower than this (default 0.001 x the model diagonal); never more than a tenth of the thinner part\'s smallest size' } } },
    cmd: 'explode_check', timeout: 600000,
  },
  {
    name: 'suggest_explode_directions',
    description: 'Which ways can a group of parts move free (no collision) for distance_mm from where it is: the six axes, the axes of its round faces (bolts, shafts, holes, bearings) and the step\'s own direction are tried. Give a step (its parts and start time) or parts / nodes (as assembled, or at time_s of the plan). Returns the directions, best first: free, or how far until which part blocks it.',
    inputSchema: { type: 'object', properties: { tab: TAB,
      step: { type: 'integer', minimum: 0, description: 'Step index (get_explode_plan): its parts, from where they are when it starts' },
      parts: { type: 'array', items: { type: 'integer' }, description: 'Part ids (get_model), instead of step' },
      nodes: { type: 'array', items: { type: 'integer' }, description: 'Model-tree node ids (get_tree), instead of step' },
      distance_mm: { type: 'number', minimum: 0.001, description: 'How far to go (default: the step\'s distance, else 0.3 x the model diagonal)' },
      time_s: { type: 'number', minimum: 0, description: 'With parts / nodes: from where the plan has them at this time (default 0: assembled)' } } },
    cmd: 'explode_directions', timeout: 600000,
  },
  {
    name: 'auto_explode_plan',
    description: 'Find a disassembly order automatically and make it the exploded-view plan (undoable): the units (the sub-assemblies and parts right below the top of the model tree, or every part with unit "part") come out one after another, each along a direction it can go without hitting anything (the six axes and the axes of its round faces; up preferred), the ones already out staying where they were put; units that hold each other come out together. The base stays (default: the largest unit). Hidden parts take no part. Only straight moves: threads, snaps and anything that needs turning are not understood. Returns the order, what came out together, what could not come out (and what holds it), and the collision check of the new plan.',
    inputSchema: { type: 'object', properties: { tab: TAB,
      base_parts: { type: 'array', items: { type: 'integer' }, description: 'Part ids (get_model) that stay (the base)' },
      base_nodes: { type: 'array', items: { type: 'integer' }, description: 'Model-tree node ids (get_tree) that stay' },
      parts: { type: 'array', items: { type: 'integer' }, description: 'Only take these parts apart (the rest stays); default all' },
      nodes: { type: 'array', items: { type: 'integer' }, description: 'Only take the parts below these nodes apart' },
      unit: { type: 'string', enum: ['assembly', 'part'], description: 'What comes out as one: the sub-assemblies right below the top of the tree (default) or every part' },
      duration_s: { type: 'number', minimum: 0.01, maximum: 60, description: 'Seconds per step (default 1); the steps follow each other' },
      margin_mm: { type: 'number', minimum: 0, description: 'Room left past the rest of the assembly (default 6 % of the model diagonal)' },
      apply: { type: 'boolean', description: 'Make it the plan (default true); false: only return it' } } },
    cmd: 'explode_auto', timeout: 1800000,
  },
  {
    name: 'export_video',
    description: 'Save the exploded-view plan of a tab as an MP4 video (H.264): it holds assembled, explodes, holds exploded (and with round_trip assembles again), rendered frame by frame at a fixed size and frame rate. The camera is fitted around everything the video shows (camera "fit", default) or kept as the view is now ("current"), and can turn orbit_deg degrees about the view\'s up axis. Measurements, sections and handles are not in the video. Needs a plan (set_explode_plan) and no section. Returns the file path, size, frames and duration.',
    inputSchema: {
      type: 'object',
      properties: {
        tab: TAB,
        path: { type: 'string', description: 'Absolute path of the .mp4 file to write (its folder must exist)' },
        overwrite: { type: 'boolean', description: 'Replace an existing file (default false: an existing file is an error)' },
        width: { type: 'integer', minimum: 64, maximum: 4096, description: 'Even number of pixels (default 1920)' },
        height: { type: 'integer', minimum: 64, maximum: 4096, description: 'Even number of pixels (default 1080)' },
        fps: { type: 'integer', enum: [24, 25, 30, 50, 60], description: 'Default 30' },
        camera: { type: 'string', enum: ['fit', 'current'] },
        orbit_deg: { type: 'number', description: 'Degrees the camera turns over the video (default 0)' },
        hold_s: { type: 'number', minimum: 0, maximum: 60, description: 'Seconds held assembled at the start and exploded at the end (default 0.5)' },
        round_trip: { type: 'boolean', description: 'Assemble again after exploding (default false)' },
      },
      required: ['path'],
    },
    cmd: 'video', timeout: 1800000,
  },
  {
    name: 'get_joints',
    description: 'Joints of a URDF robot tab: type, current value, URDF limits and the usable range (deg for revolute/continuous, mm for prismatic), home value, parent/child link, axis, mimic relation.',
    inputSchema: { type: 'object', properties: { tab: TAB } },
    cmd: 'joints',
  },
  {
    name: 'set_joints',
    description: 'Move joints of a URDF robot (values in deg for revolute/continuous, mm for prismatic). Values outside the usable range are clamped (reported in "clamped"); with ignore_limits true any value is taken as given. Mimic joints follow their master and cannot be set. Returns all joint values after the move.',
    inputSchema: {
      type: 'object',
      properties: {
        tab: TAB,
        values: { type: 'object', additionalProperties: { type: 'number' }, description: 'Joint name -> value, e.g. {"index_mcp": 45}' },
        reset: { type: 'boolean', description: 'First return every joint to its home value' },
        ignore_limits: { type: 'boolean', description: 'Lift (true) or restore (false) the URDF limits, like the "한계 무시" checkbox' },
      },
    },
    cmd: 'set_joints',
  },
  {
    name: 'set_view',
    description: 'Point the camera: a standard view (Z up) fitted to the whole model or to the given parts; "fit" keeps the direction.',
    inputSchema: { type: 'object', properties: { tab: TAB, view: { type: 'string', enum: ['iso', 'front', 'back', 'left', 'right', 'top', 'bottom', 'fit'] }, parts: PARTS }, required: ['view'] },
    cmd: 'view',
  },
  {
    name: 'set_visibility',
    description: 'Show or hide parts: "show"/"hide" the given parts, "only" shows just them, "all" shows everything.',
    inputSchema: { type: 'object', properties: { tab: TAB, action: { type: 'string', enum: ['show', 'hide', 'only', 'all'] }, parts: PARTS }, required: ['action'] },
    cmd: 'visibility',
  },
  {
    name: 'select_parts',
    description: 'Select parts (highlighted; the properties panel shows them). An empty list clears the selection.',
    inputSchema: { type: 'object', properties: { tab: TAB, parts: PARTS }, required: ['parts'] },
    cmd: 'select',
  },
  {
    name: 'set_section',
    description: 'Section view with a plane normal to x, y or z at a position in mm (world coordinates); "off" removes all section planes. Returns each axis state and its range.',
    inputSchema: {
      type: 'object',
      properties: {
        tab: TAB,
        axis: { type: 'string', enum: ['x', 'y', 'z', 'off'] },
        enabled: { type: 'boolean', description: 'Default true' },
        position_mm: { type: 'number' },
        flip: { type: 'boolean', description: 'Which side is cut away' },
        caps: { type: 'boolean', description: 'Fill the cut faces' },
      },
      required: ['axis'],
    },
    cmd: 'section',
  },
  {
    name: 'screenshot',
    description: 'PNG image of the 3D view of a tab as it is shown now (camera, pose, visibility, section).',
    inputSchema: { type: 'object', properties: { tab: TAB, max_size: { type: 'integer', minimum: 64, maximum: 4096, description: 'Longest side in pixels (default 1280)' } } },
    cmd: 'screenshot',
  },
];

/** the subset of JSON Schema the tools use; returns what is wrong, or null. Unknown properties are errors
 *  (a misspelt argument would otherwise be ignored silently). */
function invalid(schema, v, at) {
  const t = schema.type;
  if (t === 'object') {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return `${at} must be an object`;
    for (const r of schema.required || []) if (!Object.prototype.hasOwnProperty.call(v, r) || v[r] === undefined) return `${at}.${r} is required`;
    for (const [k, x] of Object.entries(v)) {
      // own properties only: 'constructor', 'toString' ... of the schema object are not arguments
      const sub = (schema.properties && Object.prototype.hasOwnProperty.call(schema.properties, k) ? schema.properties[k] : null)
        || (schema.additionalProperties && typeof schema.additionalProperties === 'object' ? schema.additionalProperties : null);
      if (!sub) return `${at}.${k} is not a known argument`;
      const e = invalid(sub, x, `${at}.${k}`);
      if (e) return e;
    }
    return null;
  }
  if (t === 'array') {
    if (!Array.isArray(v)) return `${at} must be an array`;
    if (schema.minItems && v.length < schema.minItems) return `${at} needs at least ${schema.minItems} item(s)`;
    for (let i = 0; i < v.length; i++) { const e = schema.items && invalid(schema.items, v[i], `${at}[${i}]`); if (e) return e; }
    return null;
  }
  if (t === 'string' && typeof v !== 'string') return `${at} must be a string`;
  if (t === 'boolean' && typeof v !== 'boolean') return `${at} must be true or false`;
  if ((t === 'number' || t === 'integer') && (typeof v !== 'number' || !Number.isFinite(v))) return `${at} must be a number`;
  if (t === 'integer' && !Number.isInteger(v)) return `${at} must be an integer`;
  if (schema.minimum !== undefined && v < schema.minimum) return `${at} must be >= ${schema.minimum}`;
  if (schema.maximum !== undefined && v > schema.maximum) return `${at} must be <= ${schema.maximum}`;
  if (schema.enum && !schema.enum.includes(v)) return `${at} must be one of ${schema.enum.join(', ')}`;
  return null;
}

const INSTRUCTIONS = 'StepViewer shows CAD models (STEP, SolidWorks, Parasolid, URDF robots, STL/OBJ) in a window on this PC. '
  + 'Start with viewer_status or open_files (absolute paths). Units are mm and degrees. For URDF robots use get_joints, then set_joints; '
  + 'for an exploded view use get_tree / get_model, then set_explode_plan and set_explode_time (auto_explode_plan finds an order, check_explode_plan finds collisions, suggest_explode_directions free ways; export_video saves it as MP4); '
  + 'check the result with screenshot. Commands act on the window the user used last.';

module.exports = function runMcp(ctx) {
  // ctx: { version, findPort(): Promise<port|null>, launch(): bool (false = may not start the viewer), log(msg) }
  let port = null;
  const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');

  /** POST to the viewer; `signal` (AbortSignal) drops the request, which makes the server drop the command */
  function post(p, pathName, body, timeoutMs, signal) {
    return new Promise((resolve, reject) => {
      const data = JSON.stringify(body);
      const req = http.request({ host: '127.0.0.1', port: p, method: 'POST', path: pathName, timeout: timeoutMs, signal,
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), 'X-StepViewer': '1' } }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          if (res.statusCode === 404) return reject(new Error('the running StepViewer is an older version without automation: close it and try again.'));
          try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(new Error(`bad answer (${res.statusCode})`)); }
        });
      });
      req.on('error', reject);
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.end(data);
    });
  }

  async function viewerPort(signal) {
    if (port && await ctx.findPort(port)) return port;
    port = await ctx.findPort();
    if (port) return port;
    if (signal.aborted) throw new Error('cancelled');
    if (!ctx.launch()) throw new Error('StepViewer is not running.');
    for (let i = 0; i < 100 && !port && !signal.aborted; i++) { await new Promise((r) => setTimeout(r, 200)); port = await ctx.findPort(); }
    if (!port) throw new Error(signal.aborted ? 'cancelled' : 'StepViewer did not start.');
    return port;
  }

  async function callTool(tool, args, signal) {
    let ans;
    try {
      const p = await viewerPort(signal);
      const timeout = tool.timeout || 120000;
      ans = await post(p, '/api/rpc', { cmd: tool.cmd, args, timeout_ms: timeout }, timeout + 35000, signal);
    } catch (e) {
      return { content: [{ type: 'text', text: `StepViewer: ${e.message}` }], isError: true };
    }
    if (!ans.ok) return { content: [{ type: 'text', text: JSON.stringify({ error: ans.error, rejected: ans.rejected }) }], isError: true };
    const r = ans.result;
    if (tool.cmd === 'screenshot') {
      return { content: [{ type: 'image', data: r.png, mimeType: 'image/png' }, { type: 'text', text: JSON.stringify({ tab: r.tab, width: r.width, height: r.height }) }] };
    }
    return { content: [{ type: 'text', text: JSON.stringify(ans.rejected ? { ...r, rejected: ans.rejected } : r) }] };
  }

  const inflight = new Map(); // request id -> AbortController (notifications/cancelled)
  const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
  const validId = (id) => typeof id === 'string' || (typeof id === 'number' && Number.isInteger(id));

  async function handle(msg) {
    const isObj = msg && typeof msg === 'object' && !Array.isArray(msg);
    // responses to us (exactly one of result / error): we send no requests, so a well-formed one is ignored
    if (isObj && msg.jsonrpc === '2.0' && !own(msg, 'method') && !own(msg, 'params') && validId(msg.id) && own(msg, 'result') !== own(msg, 'error')) return;
    // anything else must be a request (valid id) or a notification (no id at all): JSON-RPC 2.0, a method,
    // params (if any) an object, and no response fields
    if (!isObj || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' || (own(msg, 'id') && !validId(msg.id))
      || own(msg, 'result') || own(msg, 'error')
      || (own(msg, 'params') && (!msg.params || typeof msg.params !== 'object' || Array.isArray(msg.params)))) {
      return send({ jsonrpc: '2.0', id: isObj && validId(msg.id) ? msg.id : null, error: { code: -32600, message: 'Invalid Request' } });
    }
    const { method } = msg;
    const params = msg.params || {};
    if (!own(msg, 'id')) { // notifications
      if (method === 'notifications/cancelled' && validId(params.requestId) && inflight.has(params.requestId)) {
        inflight.get(params.requestId).abort();
        inflight.delete(params.requestId); // a cancelled request gets no response
      }
      return;
    }
    const id = msg.id;
    const fail = (code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });
    try {
      let result;
      if (method === 'tools/call') {
        const tool = typeof params.name === 'string' ? TOOLS.find((t) => t.name === params.name) : null;
        if (!tool) return fail(-32602, `Unknown tool: ${params.name}`);
        const args = params.arguments === undefined ? {} : params.arguments;
        const bad = invalid(tool.inputSchema, args, 'arguments');
        if (bad) return fail(-32602, `Invalid arguments for ${tool.name}: ${bad}`);
        const ac = new AbortController();
        inflight.set(id, ac);
        try { result = await callTool(tool, args, ac.signal); } finally { if (inflight.get(id) === ac) inflight.delete(id); }
        if (ac.signal.aborted) return;
      } else if (method === 'initialize') {
        const want = params.protocolVersion;
        result = { protocolVersion: PROTOCOLS.includes(want) ? want : PROTOCOLS[0], capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'stepviewer', title: 'StepViewer', version: ctx.version }, instructions: INSTRUCTIONS };
      } else if (method === 'ping') result = {};
      else if (method === 'tools/list') result = { tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) };
      else return fail(-32601, `Method not found: ${method}`);
      send({ jsonrpc: '2.0', id, result });
    } catch (e) {
      fail(-32603, e.message);
    }
  }

  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); continue; }
      handle(msg); // (JSON-RPC batches are not part of MCP 2025-06-18: an array is an invalid request)
    }
  });
  process.stdin.on('end', () => process.exit(0));
  ctx.log(`MCP server ready (${ctx.version})`);
};
