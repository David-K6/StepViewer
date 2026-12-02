// STEP AP203 faceted B-rep. Every triangle references shared Cartesian points.
export function facetedStep(position, index) {
  const rows = [];
  function entity(body) {
    const id = '#' + (rows.length + 1);
    rows.push(id + '=' + body + ';');
    return id;
  }
  const context = entity("APPLICATION_CONTEXT('configuration controlled 3d designs of mechanical parts and assemblies')");
  entity("APPLICATION_PROTOCOL_DEFINITION('international standard','config_control_design',1994,"+context+")");
  const mechanical = entity("MECHANICAL_CONTEXT('',"+context+",'mechanical')");
  const product = entity("PRODUCT('mold','mold','',("+mechanical+"))");
  const formation = entity("PRODUCT_DEFINITION_FORMATION_WITH_SPECIFIED_SOURCE('','',"+product+",.NOT_KNOWN.)");
  const design = entity("DESIGN_CONTEXT('',"+context+",'design')");
  const definition = entity("PRODUCT_DEFINITION('design','',"+formation+","+design+")");
  const shape = entity("PRODUCT_DEFINITION_SHAPE('','',"+definition+")");
  const mm = entity('(LENGTH_UNIT() NAMED_UNIT(*) SI_UNIT(.MILLI.,.METRE.))');
  const rad = entity('(NAMED_UNIT(*) PLANE_ANGLE_UNIT() SI_UNIT($,.RADIAN.))');
  const sr = entity('(NAMED_UNIT(*) SI_UNIT($,.STERADIAN.) SOLID_ANGLE_UNIT())');
  const tol = entity("UNCERTAINTY_MEASURE_WITH_UNIT(LENGTH_MEASURE(1.E-6),"+mm+",'distance_accuracy_value','')");
  const geom = entity("(GEOMETRIC_REPRESENTATION_CONTEXT(3) GLOBAL_UNCERTAINTY_ASSIGNED_CONTEXT(("+tol+")) GLOBAL_UNIT_ASSIGNED_CONTEXT(("+[mm,rad,sr]+")) REPRESENTATION_CONTEXT('','3D'))");
  const points = [];
  for (let i=0; i<position.length; i+=3) {
    const xyz = Array.from(position.subarray(i,i+3), v => v.toExponential(9).toUpperCase());
    points.push(entity("CARTESIAN_POINT('',("+xyz+"))"));
  }
  const faces = [];
  for (let i=0; i<index.length; i+=3) {
    const vertices = [points[index[i]], points[index[i+1]], points[index[i+2]]];
    const loop = entity("POLY_LOOP('',("+vertices+"))");
    const bound = entity("FACE_OUTER_BOUND('',"+loop+",.T.)");
    const a = index[i]*3, b = index[i+1]*3, c = index[i+2]*3;
    const u = [0,1,2].map(k => position[b+k]-position[a+k]);
    const v = [0,1,2].map(k => position[c+k]-position[a+k]);
    const n = [u[1]*v[2]-u[2]*v[1],u[2]*v[0]-u[0]*v[2],u[0]*v[1]-u[1]*v[0]];
    const dir = vector => entity("DIRECTION('',("+vector.map(x => x.toExponential(9).toUpperCase())+"))");
    const frame = entity("AXIS2_PLACEMENT_3D('',"+vertices[0]+","+dir(n)+","+dir(u)+")");
    const plane = entity("PLANE('',"+frame+")");
    faces.push(entity("FACE_SURFACE('',("+bound+"),"+plane+",.T.)"));
  }
  const shell = entity("CLOSED_SHELL('',("+faces+"))");
  const solid = entity("FACETED_BREP('mold',"+shell+")");
  const rep = entity("FACETED_BREP_SHAPE_REPRESENTATION('',("+solid+"),"+geom+")");
  entity("SHAPE_DEFINITION_REPRESENTATION("+shape+","+rep+")");
  return ["ISO-10303-21;","HEADER;","FILE_DESCRIPTION(('Faceted mold'),'2;1');",
    "FILE_NAME('mold.step','"+new Date().toISOString()+"',(''),(''),'StepViewer','StepViewer','');",
    "FILE_SCHEMA(('CONFIG_CONTROL_DESIGN'));","ENDSEC;","DATA;",...rows,"ENDSEC;","END-ISO-10303-21;"].join('\n');
}
