import assert from 'node:assert/strict';
import init from 'manifold-3d';
import occt from 'occt-import-js';
import { designMold } from '../app/mold.mjs';
import { facetedStep } from '../app/mold-step.mjs';

const api = await init();
api.setup();
const reader = await occt();
const master = api.Manifold.cylinder(9, 11, 11, 32).translate([12, 18, -4]);
const mesh = master.getMesh();

for (const axis of ['auto', '0', '1', '2']) {
  for (const pins of [false, true]) {
    for (const insert of [false, true]) {
      const options = { axis, pins, insert, percent: 37, wall: 4 };
      const parts = designMold(api, mesh.vertProperties, mesh.triVerts, options);
      assert.equal(parts.length, 2 + Number(pins) * 2 + Number(insert));
      const solids = [];
      for (const part of parts) {
        const geometry = new api.Mesh({numProp: 3, vertProperties: part.position, triVerts: part.index});
        const solid = api.Manifold.ofMesh(geometry);
        assert.equal(solid.status(), 'NoError');
        assert.ok(solid.volume() > 0);
        for (const other of solids) assert.ok(Math.abs(solid.intersect(other).volume()) < 1e-4);
        if (part.name === 'upper' || part.name === 'lower')
          assert.ok(Math.abs(solid.intersect(master).volume()) < 1e-4);
        solids.push(solid);
        const step = new TextEncoder().encode(facetedStep(part.position, part.index));
        const result = reader.ReadStepFile(step, null);
        assert.equal(result.meshes.length, 1);
        assert.ok(result.meshes[0].index.array.length > 0);
      }
    }
  }
}
// A central inlet would leave the off-center boss ten millimeters above it.
const boss = api.Manifold.cube([10,10,10]).translate([1,1,14]);
const stepped = api.Manifold.cube([40,30,14]).add(boss).getMesh();
const upper = designMold(api, stepped.vertProperties, stepped.triVerts,
  {axis:'2', pins:false, insert:false, percent:50, wall:4})[1];
const upperSolid = api.Manifold.ofMesh(new api.Mesh({numProp:3, vertProperties:upper.position, triVerts:upper.index}));
const roof = api.Manifold.cube([10,10,4]).translate([1,1,24]);
assert.ok(roof.subtract(upperSolid).volume() > 4, 'pour hole passes through the roof above the boss');
console.log('Passed 16 mold configurations, cavity and component fit, STEP import, and off-center inlet.');
