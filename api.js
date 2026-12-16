// The catalogue of everything a Marbler script can call, shaped like tool definitions.
// Scripts work on a 0-100 page, the way CSS percentages do: x is % of the tank's width from
// the left, y is % of its height from the top, and sizes are % of its width, so circles stay
// round. The engine works in mm, and toMm/fromMm here are the only conversion between them.
// The assistant's instructions are generated from this too, and engine.test.mjs checks it
// against the engine. Each param is [name, type, default or null, description, unit].
const AT = ['at', 'number', null, 'start time in seconds; defaults to the timeline cursor'];
const X = ['x', 'number', 50, '% of width from the left', 'x'];
const Y = ['y', 'number', 50, '% of height from the top', 'y'];
const COLOR = (def) => ['color', 'color', def, "CSS colour, palette ink, or 'clear' (real gall water that cuts open holes showing the bath without tinting it)"];
const SHIMMER = ['shimmer', 'number', 0, '0 to 1, metallic ink'];
const size = (name, def, description) => [name, 'number', def, `${description}, % of width`, 'w'];
const SPEED = (def) => ['speed', 'number', def, '% of width per second', 'w'];

export const COMMANDS = [
  // Ink
  { name: 'drop', group: 'Ink', summary: 'One drop of ink. Does not advance the timeline.', params: [
    X, Y,
    ['quantity', 'number', 1.5, 'amount of ink, as % of the tank area at plain size', 'q'],
    ['dispersion', 'number', 0.8, 'growth speed, 1/s'],
    ['spreading', 'number', 4, 'how many times its plain area a drop can grow: alone on clear water it reaches this on every simulator, but in the outline films a drop landing in ink stops at its plain size, so for drops stacked on ink 1 looks the same everywhere; higher also pushes other ink harder, like adding surfactant'],
    ['gall', 'number', null, 'ox gall: more spreads further, and a drop opens only over weaker ink, otherwise staying a dot; left out, the bath\'s gall (see gall()), or none, which always opens'],
    ['thin', 'number', null, 'paint thick ↔ thin, 0 to 1 (0.5, or left out, is ordinary paint): water in the colour thins its gall too, so it opens a little less, and it prints lighter; thick is the reverse'],
    ['oil', 'number', 0, 'Shell: 0 to 1 makes rings darker in the middle than at the edge, as oil in the colour does; 0.75 is Jaffer\'s fitted walnut-oil shell. Negative makes the middle pale instead'],
    ['bands', 'number', 5, 'Shell: how many rings, 2 to 12'],
    ['turpentine', 'number', 0, 'Stormont: 0 to 1; as it spreads the colour breaks into a lace of real holes showing the bath, more and finer with more turpentine'],
    ['evaporation', 'number', 0, 'Stormont: seconds over which the holes partly close again as the turpentine evaporates; 0 leaves them open'],
    COLOR('#1f4e79'), SHIMMER, AT,
  ] },
  { name: 'heartDrop', group: 'Ink', summary: 'A heart of ink with a fine point, landing whole: it pushes the ink round it aside as it lands, then holds its shape and never spreads. Does not advance the timeline.', params: [
    X, Y,
    ['quantity', 'number', 1.5, 'amount of ink, as for drop: the heart covers what a lone drop of this much spreads to', 'q'],
    ['angle', 'number', 0, 'degrees; 0 points down, 90 points right, 180 up'],
    ['variation', 'number', 0.3, '0 to 1; how much its proportions differ from the plain heart'],
    COLOR('#1f4e79'), SHIMMER,
    ['seed', 'number', null, 'fixes the variation; left out, it is picked for you'],
    AT,
  ] },
  { name: 'broom', group: 'Ink', summary: 'A broom-straw throw, as for stone and vein marbling: many drops of one colour land at once, of very different sizes, and spread a long way until they meet. It only places the drops; how they spread, join or keep apart is up to the simulator (see separate()). Does not advance the timeline.', params: [
    ['n', 'number', 60, 'how many drops'], X, Y,
    ['w', 'number', 100, 'width of the area thrown over, % of width', 'w'],
    ['h', 'number', 100, 'height of the area thrown over, % of height', 'h'],
    ['size', 'number', 0.15, 'typical amount of ink per drop, as for drop', 'q'],
    ['spread', 'number', 1, 'how much sizes vary: 0 all alike, 1 a few large among many small'],
    ['spreading', 'number', 25, 'how many times its plain area a drop can grow on open water'],
    ['dispersion', 'number', 1.5, 'growth speed, 1/s'],
    ['gall', 'number', null, 'as for drop'],
    ['thin', 'number', null, 'as for drop'],
    COLOR('#1f4e79'), SHIMMER,
    ['colors', 'color[]', null, 'optional array of CSS colours or palette inks picked at random per drop'],
    ['turpentine', 'number', 0, 'passed on to every drop, as for drop: 0 to 1, a Stormont lace of holes'],
    ['evaporation', 'number', 0, 'passed on to every drop, as for drop'],
    ['oil', 'number', 0, 'passed on to every drop, as for drop: a Shell, darker in the middle'],
    ['bands', 'number', 5, 'passed on to every drop with oil, as for drop'],
    AT,
  ] },
  { name: 'drops', group: 'Ink', summary: 'Random scatter of drops in a box centred on x, y.', params: [
    ['n', 'number', 20, 'how many'], X, Y,
    ['w', 'number', 100, 'box width, % of width', 'w'],
    ['h', 'number', 100, 'box height, % of height', 'h'],
    ['quantity', 'number', 0.7, 'amount of ink per drop, as for drop', 'q'],
    ['spread', 'number', 0.3, 'random size variation, 0 to 1'],
    ['dispersion', 'number', 0.8, '1/s'],
    ['spreading', 'number', 4, 'as for drop'],
    ['gall', 'number', null, 'as for drop'],
    ['colors', 'color[]', ['#1f4e79'], 'cycled through; CSS colours or palette inks'],
    ['stagger', 'number', 0, 'spreads start times over this many seconds'],
    AT,
  ] },
  { name: 'fillDots', group: 'Ink', summary: 'Fills the surface with dots of varying size and colour, largest holes first, so sizes form a natural hierarchy. Dots start together, and go around ink already there or on its way, so it can place few or none on a full tank; use over: true for dots on top. It can\'t foresee where tools still queued will move ink, so run it before them, or use over. For a pleasing fill, use a wide size range and several colours, and leave out any ink that matches the bath or it will disappear.', params: [
    ['count', 'number', 150, 'most dots to place; it stops sooner if no hole is big enough. On a repeating tank dots can sit across the edges'],
    size('min', 0.8, 'smallest dot radius'),
    size('max', 6, 'largest dot radius'),
    size('gap', 0.3, 'clear space kept between dots'),
    size('margin', 0, 'clear space kept from the tank edge'),
    ['tightness', 'number', 0.6, 'how fully a dot fills its hole, 0 to 1; lower varies sizes more'],
    ['colors', 'color[]', ['#1f4e79'], 'CSS colours or palette inks; neighbours avoid matching'],
    ['rings', 'number', 1, 'colours stacked in each dot, for targets; each layer waits for the last to settle'],
    ['dispersion', 'number', 0.8, '1/s'],
    SHIMMER,
    ['over', 'boolean', false, 'true places dots on top of existing ink instead of around it'],
    ['gall', 'number', null, 'as for drop'],
    AT,
  ] },
  { name: 'spray', group: 'Ink', summary: 'A spray bottle: many fine dots of varying size around a point, most of them tiny and thickest in the middle. Good for the very fine spatter of traditional marbling. Call it several times for layers or several places. It does not advance the timeline.', params: [
    X, Y,
    size('radius', 15, 'how far the spray reaches'),
    ['n', 'number', 150, 'how many dots; keep the whole script to about 600'],
    size('min', 0.05, 'smallest dot radius'),
    size('max', 0.6, 'largest dot radius'),
    ['skew', 'number', 3, 'the mix of sizes: 3 mostly tiny dots, 1 an even mix, 0.5 mostly big ones'],
    ['colors', 'color[]', ['#1f4e79'], 'picked at random; CSS colours or palette inks'],
    ['dispersion', 'number', 4, '1/s'],
    ['stagger', 'number', 0.4, 'spreads start times over this many seconds'],
    ['gall', 'number', null, 'as for drop'],
    ['thin', 'number', null, 'as for drop'],
    ['turpentine', 'number', 0, 'passed on to every drop, as for drop: 0 to 1, a Stormont lace of holes'],
    ['evaporation', 'number', 0, 'passed on to every drop, as for drop'],
    ['oil', 'number', 0, 'passed on to every drop, as for drop: a Shell, darker in the middle'],
    ['bands', 'number', 5, 'passed on to every drop with oil, as for drop'],
    AT,
  ] },
  { name: 'text', group: 'Ink', summary: 'Prints text as ink, centred on x, y. It never expands, but later tools move it.', params: [
    ['string', 'string', '', 'the text'], X, Y,
    size('size', 8, 'text size'),
    ['font', 'string', 'serif', 'serif, sans, mono, script or display'],
    COLOR('#1a1a1a'), SHIMMER, AT,
  ] },
  { name: 'print', group: 'Ink', summary: 'Prints closed outlines as one even-odd shape. It never expands, but later tools move it.', params: [
    ['contours', 'number[][]', null, 'required; loops of [x0, y0, x1, y1, ...] in page coordinates', 'contours'],
    COLOR('#1a1a1a'), SHIMMER, AT,
  ] },
  { name: 'paint', group: 'Ink', summary: 'Lays ink along a path like a loaded brush. It never expands and sits on top without pushing, but later tools move it. Does not advance the timeline.', params: [
    ['path', '[x, y][]', null, 'required', 'points'],
    size('width', 3, 'brush width'),
    COLOR('#1f4e79'), SHIMMER,
    ['taper', 'number', 0, '0 keeps the width; 1 narrows to points at both ends'],
    size('wobble', 0, 'how far the line wanders'),
    ['swell', 'number', 0, 'how much the width varies along the line, 0 to 1'],
    size('period', 0, 'makes the wobble repeat over this distance, for tiling; 0 does not repeat'),
    ['seed', 'number', null, 'fixes the wobble; left out, it is picked for you'],
    ['under', 'boolean', false, 'true lays it beneath ink already there'],
    AT,
  ] },
  { name: 'stripes', group: 'Ink', summary: 'Fills the tank with hand-laid bands of colour, no water showing between them. A starting point for combing: rake across them for chevrons. Does not advance the timeline.', params: [
    ['angle', 'number', 0, 'the direction the bands run, degrees'],
    ['count', 'number', 16, 'how many bands'],
    ['colors', 'color[]', ['#1f4e79'], 'CSS colours or palette inks; picked so that neighbours differ, or in order when variation is 0'],
    ['variation', 'number', 0.6, 'how uneven the bands are, 0 to 1'],
    size('wobble', null, 'how far the bands wander; 0 is dead straight, and left out it picks a little to suit their width'),
    ['slivers', 'number', 0.5, 'thin tapered streaks of another colour per band'],
    ['over', 'boolean', true, 'false puts the bands around existing ink instead of on top of it'],
    AT,
  ] },
  // Tools
  { name: 'rake', group: 'Tools', summary: 'A comb dragged along a line or path. Advances the timeline.', params: [
    ['from', '[x, y]', null, 'start; use with to', 'point'],
    ['to', '[x, y]', null, 'end; use with from', 'point'],
    ['path', '[x, y][]', null, 'instead of from and to', 'points'],
    ['teeth', 'number', 10, 'tooth count'],
    size('spacing', 5, 'distance between teeth'),
    ['offsets', 'number[]', null, 'sideways tooth positions, % of width, instead of teeth and spacing', 'sizes'],
    SPEED(10),
    size('D', 1, 'tooth size; the effect is steep: under about 0.4 barely moves ink at normal speed, about 1 to 2 drags a broad path, and faster tools drag more'),
    size('waveAmp', 0, 'weave height; 0 means a straight rake, so set this for waveShape to do anything'),
    size('waveLength', 10, 'length of one weave'),
    ['waveShape', 'string', 'sine', 'the weave: straight, sine, scallop, points, zigzag, fin, breaker (crest hangs over), curl (loops over itself), spiral (winds into a spiral at each crest), wave (a breaking surf wave), shell (overlapping arches), flick (long slide, small flick) or hook (teardrop under each crest)'],
    size('width', 0, 'how much space each tine takes up; ink bulges aside and closes behind it; 0 is a point of force'),
    ['reach', 'number', null, "how far each tine's pull may reach, as a share of the gap to the next tine; left out, the simulator's own rule (0.5 today); more lets a fine or wavy comb drag further, but past about 1 the teeth move the sheet as one paddle"],
    ['ease', 'number', 0, 'seconds the comb takes to come up to speed at the start and to slow to a stop at the end; 0 starts and stops at full speed'],
    ['angle', 'number', null, "which way the comb faces, degrees, as fullRake's: 0 right, 90 up, 180 left, 270 down; its row of teeth lies across that, whichever way the path goes. Left out, it faces the path's first direction"],
    AT,
    ['fullSpan', 'boolean', false, "set by fullRake: straight, evenly spaced teeth across the whole tank; a fine one moves ink as a comb (nonpareil arches)"],
  ] },
  { name: 'fullRake', group: 'Tools', summary: 'A rake across the whole tank with evenly spaced teeth.', params: [
    ['angle', 'number', 0, 'degrees; 0 right, 90 up, 180 left, 270 down'],
    ['teeth', 'number', 10, 'tooth count'],
    size('offset', 0, 'slides the teeth sideways'),
    SPEED(20),
    size('D', 1, 'tooth size'),
    size('waveAmp', 0, 'weave height; 0 means a straight rake, so set this for waveShape to do anything'),
    size('waveLength', 10, 'length of one weave'),
    ['waveShape', 'string', 'sine', 'the weave: straight, sine, scallop, points, zigzag, fin, breaker (crest hangs over), curl (loops over itself), spiral (winds into a spiral at each crest), wave (a breaking surf wave), shell (overlapping arches), flick (long slide, small flick) or hook (teardrop under each crest)'],
    size('width', 0, 'how much space each tine takes up; ink bulges aside and closes behind it; 0 is a point of force'),
    size('overhang', null, 'how far the teeth start and end past the edges; left out, 2 cm on a plain tank and none on a repeating one, where anything past an edge is raked again at the other'),
    ['reach', 'number', null, "how far each tine's pull may reach, as a share of the gap between tines; left out, the simulator's own rule (0.5 today); more lets a fine or wavy comb drag further"],
    ['ease', 'number', 0, 'seconds the comb takes to come up to speed at the start and to slow to a stop at the end; 0 starts and stops at full speed'],
    AT,
  ] },
  { name: 'doubleComb', group: 'Tools', summary: 'Two full rakes fastened together, as in Woolnough\'s Antique zigzag and the Peacock comb: the hind bar\'s teeth sit in the middle of the front bar\'s gaps, gap behind it, so with a weave each hind tooth catches the bottom of the loop the front one made. Follow it with settle().', params: [
    ['angle', 'number', 0, 'degrees; 0 right, 90 up, 180 left, 270 down'],
    ['teeth', 'number', 10, 'tooth count'],
    size('offset', 0, 'slides the teeth sideways'),
    SPEED(20),
    size('D', 1, 'tooth size'),
    size('waveAmp', 0, 'weave height; 0 means a straight rake, so set this for waveShape to do anything'),
    size('waveLength', 10, 'length of one weave'),
    ['waveShape', 'string', 'sine', 'the weave: straight, sine, scallop, points, zigzag, fin, breaker (crest hangs over), curl (loops over itself), spiral (winds into a spiral at each crest), wave (a breaking surf wave), shell (overlapping arches), flick (long slide, small flick) or hook (teardrop under each crest)'],
    size('width', 0, 'how much space each tine takes up; ink bulges aside and closes behind it; 0 is a point of force'),
    size('overhang', null, 'how far the teeth start and end past the edges; left out, 2 cm on a plain tank and none on a repeating one, where anything past an edge is raked again at the other'),
    ['ease', 'number', 0, 'seconds the comb takes to come up to speed at the start and to slow to a stop at the end; 0 starts and stops at full speed'],
    size('gap', 2.5, 'how far the hind bar follows the front one'),
    AT,
  ] },
  { name: 'stylus', group: 'Tools', summary: 'One tine along a path, straight or weaving (sine, zigzag, curl, etc.).', params: [
    ['path', '[x, y][]', null, 'required', 'points'],
    SPEED(10),
    size('D', 1, 'tine size'),
    size('waveAmp', 0, 'weave height; 0 means a straight stroke, so set this for waveShape to do anything'),
    size('waveLength', 10, 'length of one weave'),
    ['waveShape', 'string', 'sine', 'the weave: straight, sine, scallop, points, zigzag, fin, breaker (crest hangs over), curl (loops over itself), spiral (winds into a spiral at each crest), wave (a breaking surf wave), shell (overlapping arches), flick (long slide, small flick) or hook (teardrop under each crest)'],
    size('width', 0, 'how much space each tine takes up; ink bulges aside and closes behind it; 0 is a point of force'),
    AT,
  ] },
  { name: 'stir', group: 'Tools', summary: 'Circular tines.', params: [
    X, Y,
    ['radii', 'number[]', [10, 20, 30], '% of width; a negative radius reverses that ring', 'sizes'],
    ['degrees', 'number', 180, 'positive is counter-clockwise'],
    ['rate', 'number', 60, 'degrees per second'],
    size('D', 3, 'tine size'),
    AT,
  ] },
  { name: 'erase', group: 'Tools', summary: 'Removes ink at a point. By default ink inside the radius drains away and the surface around it slides in to fill the space.', params: [
    X, Y,
    size('radius', 5, 'how much it takes away'),
    ['duration', 'number', 1, 'seconds, for drain'],
    ['mode', 'string', 'drain', 'drain: ink and water go, and the surface closes up. lift: only the ink goes, at once, leaving bare water'],
    AT,
  ] },
  { name: 'hearts', group: 'Tools', summary: 'Heart strike (also heartStrike()). Bends every loop that is already round into a heart of the same area and middle, pointing the way angle says; the rings of a target bend together and stay nested, and odd shapes and frozen ink are left alone. style "tine" instead drags a small tine through the middle of each loop, the older way. Follow it with settle() to wait for it.', params: [
    ['angle', 'number', 0, 'the way the points face, as for heartDrop: 0 points down, 90 right, 180 up. Before 2026-11-09 it was the strike\'s direction, 270 down: an old angle a is now a + 90', 'strike'],
    ['style', 'string', 'bend', '"bend" round loops into hearts, or "tine" to drag a tine through each'],
    ['variation', 'number', 0.3, 'bend: 0 to 1, how much each heart differs from the plain one'],
    ['above', 'number', 130, 'tine: where each tine starts, as a percentage of the way from the middle to the edge; 100 is the edge'],
    ['below', 'number', 130, 'tine: where each tine ends, likewise'],
    ['pull', 'number', 25, 'tine: how widely each tine pulls, as a percentage of its own loop\'s radius'],
    size('min', 0, 'leaves alone loops with a smaller radius than this'),
    size('max', 1000, 'leaves alone loops with a larger radius than this'),
    SPEED(20),
    ['duration', 'number', 1.5, 'bend: seconds the bend takes'],
    ['seed', 'number', null, 'bend: fixes the variation; left out, it is picked for you'],
    AT,
  ] },
  { name: 'freeze', group: 'Tools', summary: 'Freezes the topmost ink at a point: nothing moves it until it is unfrozen, and it draws on top.', params: [
    X, Y, AT,
  ] },
  { name: 'unfreeze', group: 'Tools', summary: 'Unfreezes the topmost frozen ink at a point.', params: [
    X, Y, AT,
  ] },
  { name: 'unfreezeAll', group: 'Tools', summary: 'Unfreezes all ink.', params: [
    AT,
  ] },
  { name: 'vortex', group: 'Tools', summary: 'A swirl.', params: [
    X, Y,
    ['circulation', 'number', 3000, 'strength; about 100 is gentle and 3000 is very strong', 'w2'],
    ['duration', 'number', 3, 'seconds'],
    AT,
  ] },
  { name: 'jiggle', group: 'Tools', summary: 'Waves across the whole tank.', params: [
    ['angle', 'number', 0, 'direction of the wave, degrees'],
    size('period', 20, 'wavelength'),
    size('amplitude', 3, 'movement across the wave'),
    size('compression', 0, 'movement along the wave'),
    size('offset', 0, 'slides the wave'),
    ['duration', 'number', 2, 'seconds'],
    AT,
  ] },
  { name: 'wriggle', group: 'Tools', summary: 'Rings twisting back and forth around a centre.', params: [
    X, Y,
    size('period', 15, 'ring spacing'),
    ['degrees', 'number', 20, 'twist'],
    size('radial', 0, 'movement in and out'),
    ['duration', 'number', 2, 'seconds'],
    AT,
  ] },
  { name: 'air', group: 'Tools', summary: 'A breath of air over the whole bath: a smooth random flow that stretches and swirls the ink without changing its area, so patterns loosen and wander. Works in every simulator, and in Wake it also sets the bath moving. Advances the timeline.', params: [
    size('scale', 20, 'size of the eddies'),
    ['strength', 'number', 5, 'how hard the air blows, % of width per second (speed is the old name and still works)', 'w'],
    ['octaves', 'number', 2, 'layers of detail, 1 to 4; each adds eddies half the size'],
    ['duration', 'number', 2, 'seconds'],
    ['seed', 'number', null, 'a whole number; the same seed gives the same breath. Left out, a fresh one is drawn'],
    AT,
  ] },
  { name: 'shift', group: 'Tools', summary: 'Moves everything in the tank.', params: [
    ['dx', 'number', 0, '% of width; positive is right', 'w'],
    ['dy', 'number', 0, '% of height; positive is down', 'dy'],
    ['duration', 'number', 1, 'seconds'],
    AT,
  ] },
  { name: 'turn', group: 'Tools', summary: 'Rotates everything in the tank around a point. Not available on a repeating tank, where it throws.', params: [
    X, Y,
    ['degrees', 'number', 90, 'positive is counter-clockwise'],
    ['duration', 'number', 1, 'seconds'],
    AT,
  ] },
  // Tank settings
  { name: 'simulator', group: 'Tank', summary: 'Picks which simulator runs the script (put at the top of the script). Valid ids: \'classic\', \'film\', \'wake\', \'marangoni\'.', params: [
    ['id', 'string', 'wake', 'simulator id: classic, film, wake, or marangoni'],
  ] },
  { name: 'calm', group: 'Tank', summary: 'Lets it settle: every drop still spreading keeps the size it has now, so the ink stops pushing and the tank comes to rest. No ink is removed or moved. Only Film, Wake and Marangoni Fluid need it; elsewhere it does nothing.', params: [
    AT,
  ] },
  { name: 'recordStart', group: 'Timing', summary: 'Marks where video recording begins when the script is run with Record. Accepts optional width, height, fps, speed, holdEnd, and skipIdle overrides. Ignored during normal Run.', params: [
    ['width', 'number', null, 'output video width in pixels (even)'],
    ['height', 'number', null, 'output video height in pixels (even, optional)'],
    ['fps', 'number', null, 'frames per second (default 30)'],
    ['speed', 'number', null, 'simulated seconds per video second (1, 2, 3, 4, 8)'],
    ['holdEnd', 'number', null, 'seconds to hold the final frame (default 2)'],
    ['skipIdle', 'boolean', null, 'skip stretches where nothing is moving'],
    AT,
  ] },
  { name: 'recordStop', group: 'Timing', summary: 'Marks where video recording stops when the script is run with Record. Ignored during normal Run.', params: [
    AT,
  ] },
  { name: 'walls', group: 'Tank', summary: 'Hard edges: ink stays inside the tank and flattens against the walls.', params: [
    ['on', 'boolean', true, ''], AT,
  ] },
  { name: 'separate', group: 'Tank', summary: 'Keep cells separate (on by default): two drops whose spreading fronts meet keep a hairline seam between them, even of one colour, while a drop that lands inside a drop of its own colour merges into it. Off, touching drops of one colour join. Each simulator shows it in its own way.', params: [
    ['on', 'boolean', true, ''],
    ['seam', 'number', null, 'width of the seam in mm; null for the default, 0.6'],
    ['share', 'number', null, 'where a cell faces bare bath its seam widens to this share of the square root of its area (at least seam), so bigger cells have wider channels; null for the default, 0.03; 0 keeps every seam the same'],
    AT,
  ] },
  { name: 'coalesce', group: 'Tank', summary: 'Cells only, off by default: two cells of one colour pressed together hard enough, for long enough that the bath between them drains, become one cell (as touching bubbles in a foam). Never different colours.', params: [
    ['on', 'boolean', true, ''],
    ['pressure', 'number', null, 'how hard they must press, in the film law\'s units (default 30); lower merges sooner'],
    ['drain', 'number', null, 'how long, as pressure above that times seconds (default 3)'],
    AT,
  ] },
  { name: 'ribbonCut', group: 'Tank', summary: 'The thin-ink cut (on by default): while a tool moves ink, ribbons stretched thinner than half a millimetre are cut away, which keeps long sessions fast. Squeezed ink is never cut. Off, every thread stays however thin, and a heavily combed tank gets slower.', params: [
    ['on', 'boolean', true, ''], AT,
  ] },
  { name: 'tile', group: 'Tank', summary: 'Makes the tank a tile that repeats in both directions: what leaves one edge comes back in at the other, and exports join seamlessly. Only simulators that support it allow this.', params: [
    ['on', 'boolean', true, ''],
    ['offset', 'string', null, "null for a straight repeat, 'brick' to shift each row of tiles by half a tile, or 'halfDrop' to shift each column"],
    AT,
  ] },
  { name: 'openWater', group: 'Tank', summary: 'Legacy compatibility command: on turns on Classic open-water spreading; off uses standard Classic. Prefer choosing Film or Classic in the Simulator menu.', params: [
    ['on', 'boolean', true, ''], AT,
  ] },
  { name: 'bath', engine: 'setBath', group: 'Tank', summary: 'Sets the colour of the water, which is the background. It applies straight away and is not ink, so tools do not move it.', params: [
    ['color', 'color', null, 'CSS colour or palette ink; null removes it, leaving the tank see-through in exports'],
  ] },
  { name: 'viscosity', engine: 'setViscosity', group: 'Tank', summary: 'Sets how thick the bath is, for everything from here on. It applies straight away. Under the Wake simulator, thin baths keep moving after a tool stops: curls and long feathers need about 5 to 60, and 1000 stays crisp and still. It starts at 100, near a real carrageenan size.', params: [
    ['value', 'number', 100, 'viscosity in mm²/s, from 5 (thin as water) to 20000'],
  ] },
  { name: 'gall', engine: 'setGall', group: 'Tank', summary: 'Ox gall for the whole bath, as a marbler adds a little more with each colour. Every drop that does not set its own gall gets start + step × k, where k counts the colours thrown before its own since the tank was cleared, so each new colour opens over the last and pushes it into veins. A drop with no more gall than the ink it lands on stays a dot. on: false turns it off again.', params: [
    ['on', 'boolean', true, 'false goes back to every drop opening'],
    ['start', 'number', 1, 'gall for the first colour; 1 spreads as drops always have'],
    ['step', 'number', 0.15, 'how much more each later colour gets'],
    ['most', 'number', 7, 'how far the strongest gall can spread a drop on clear water, times its plain area, 2 to 50; higher thins veins'],
  ] },
  { name: 'flow', engine: 'setFlow', group: 'Tank', summary: 'Tunes the moving bath in Wake and Marangoni Fluid, for everything from here on. Pass preset (\'calm\', \'curling\', \'whorls\', or \'storm\') to apply a Moving bath preset (including its viscosity), or override push, friction, coast, and cell individually.', params: [
    ['preset', 'string', null, 'moving bath preset: calm, curling, whorls, or storm'],
    ['cell', 'number', null, 'flow grid cell size in mm, from 1.5 to 20 (default 7); smaller keeps smaller curls but each halving costs about four times as much per tick'],
    ['friction', 'number', null, 'the least drag from the tank floor, per second, from 0 to 10 (default 0.25); thick baths add their own. Lower lets the bath coast longer'],
    ['coast', 'number', null, 'the longest the bath keeps moving after a tool stops, in seconds, from 1 to 600 (default 25)'],
    ['push', 'number', null, 'how hard a tine pushes the bath, as a multiple of normal, from 0 to 20 (default 1); about 3 makes wakes curl into whorls, and 10 is chaos'],
    ['jet', 'boolean', false, 'keeps the classic un-capped pin jet that can roll and carry ink ahead of moving tines (on GPU Marangoni Fluid, skips drag fade and speed caps; on Wake/CPU Fluid, matches classic behaviour); off by default so ink clears cleanly around tines'],
  ] },
  { name: 'seed', engine: 'setSeed', group: 'Tank', returns: 'number', summary: 'Sets the random seed for everything from here on (random(), fillDots, drops, broom, spray, heartDrop, hearts, air). Call seed() with no value (or value: null) for a fresh true random seed on every run, or seed({ value: 42 }) (or seed(42) / seed(\'sunset\')) for a repeatable layout. Returns the chosen seed number; Copy session records that exact seed so any favourite result replays identically.', params: [
    ['value', 'number', null, 'a whole number (or string) for a repeatable sequence, or null / omitted for a fresh random seed every run'],
  ] },
  // Timeline
  { name: 'inOrder', group: 'Timeline', summary: 'Each following action starts gap seconds after the previous one finishes.', params: [
    ['gap', 'number', 0.5, 'seconds'],
  ] },
  { name: 'allAtOnce', group: 'Timeline', summary: 'Following drops start together again (the default).' },
  { name: 'wait', group: 'Timeline', positional: 'seconds', summary: 'Moves the timeline on.' },
  { name: 'settle', group: 'Timeline', summary: 'Everything after this waits until every drop has stopped growing and every tool has finished. Use it before raking. Any `at` after a `settle()` is relative to when that settle finishes.' },
  { name: 'together', group: 'Timeline', summary: 'Runs all actions inside `together(() => { ... })` at the same time from the current timeline position (even right after `settle()`), then waits until the longest finishes.' },
  // Helpers
  { name: 'random', group: 'Helpers', summary: 'Seeded random number from 0 to 1.', returns: 'number' },
  { name: 'palette', group: 'Helpers', positional: 'name', summary: 'Looks up a palette, built-in or saved. Any ink can be passed as color, or inks as colors.', returns: '{ name, bath, inks }' },
];

// Heart strike's own name, since Heart drop arrived. The same command as hearts().
COMMANDS.splice(COMMANDS.findIndex((c) => c.name === 'hearts') + 1, 0, {
  ...COMMANDS.find((c) => c.name === 'hearts'), name: 'heartStrike', engine: 'hearts', summary: 'Another name for hearts(): Heart strike.',
});

export const VALUES = [
  { name: 'W', summary: 'page width, always 100' },
  { name: 'H', summary: 'page height, always 100' },
  { name: 'ASPECT', summary: "the tank's height divided by its width. A vertical distance of d % of width is d / ASPECT in y, so use it for equal spacing both ways" },
  { name: 'PALETTES', summary: 'every palette, built-in and saved, as an array of { name, bath, inks }' },
];

const byName = new Map(COMMANDS.map((c) => [c.name, c]));
const paramsOf = (name) => byName.get(name)?.params ?? [];

// mL covering a share of the tank. The engine's final area is quantity * 1000 / film.
const mlPerPercent = ({ width, height, film }) => ((width * height) / 100) * film / 1000;

// Heart strike's angle (row 62, item 8): scripts and the tool give it as Heart drop does, 0 pointing
// down, 90 right, 180 up. The engine (and every saved log) keeps the strike's own direction of
// travel, 270 down, so saved tanks replay exactly; these convert between the two.
export const strikeToEngine = (a) => (((a - 90) % 360) + 360) % 360;
export const strikeFromEngine = (a) => (((a + 90) % 360) + 360) % 360;

// Each unit as [page value to mm, mm to page value]; arrays and points build on these.
function units(tank) {
  const { width: W, height: H } = tank;
  const k = W / 100;
  const x = [(v) => ((v - 50) / 100) * W, (v) => (v / W) * 100 + 50];
  const y = [(v) => ((50 - v) / 100) * H, (v) => 50 - (v / H) * 100];
  const point = [([a, b]) => [x[0](a), y[0](b)], ([a, b]) => [x[1](a), y[1](b)]];
  const w = [(v) => v * k, (v) => v / k];
  const each = ([to, from]) => [(list) => list.map(to), (list) => list.map(from)];
  const flat = (pick) => (loop) => Array.from(loop, (v, i) => (i % 2 ? y : x)[pick](v));
  return {
    x, y, point, w,
    points: each(point),
    sizes: each(w),
    contours: each([flat(0), flat(1)]),
    h: [(v) => (v / 100) * H, (v) => (v / H) * 100],
    dy: [(v) => -(v / 100) * H, (v) => -(v / H) * 100],
    q: [(v) => v * mlPerPercent(tank), (v) => v / mlPerPercent(tank)],
    w2: [(v) => v * k * k, (v) => v / (k * k)],
    strike: [strikeToEngine, strikeFromEngine],
  };
}

// Fills in defaults and converts one command's options from page units to mm.
// Options renamed (row 62, item 9): { command: { old name: new name } }. A script or saved session
// with the old name still works.
const RENAMED = { air: { speed: 'strength' } };

export function toMm(name, options, tank) {
  const table = units(tank);
  const out = { ...options };
  for (const [was, now] of Object.entries(RENAMED[name] ?? {})) if (out[now] === undefined && out[was] !== undefined) { out[now] = out[was]; delete out[was]; }
  for (const [key, , def, , unit] of paramsOf(name)) {
    if (out[key] === undefined && def !== null) out[key] = def;
    if (out[key] !== undefined && unit) out[key] = table[unit][0](out[key]);
  }
  return out;
}

const tidy = (v) => (Array.isArray(v) ? v.map(tidy) : typeof v === 'number' ? Number(v.toFixed(4)) : v);

// The reverse of toMm, for writing a session out as a script.
export function fromMm(name, args, tank) {
  const table = units(tank);
  const renamed = RENAMED[name] ?? {};
  // Same order, new names: the script reads as the session was written.
  const out = Object.fromEntries(Object.entries(args).map(([k, v]) => [renamed[k] ?? k, v]));
  for (const [key, , , , unit] of paramsOf(name)) {
    if (out[key] !== undefined && unit) out[key] = tidy(table[unit][1](out[key]));
  }
  return out;
}

// Sidebar sliders run 0 to 100 across a setting's useful range. Ranges that span a lot,
// like 0.1 to 4, are curved so that the small values get their share of the slider.
const curved = (min, max) => min > 0 && max / min >= 10;

// `over` carries a slider past 100, in a straight line from max to over.value at over.top.
export function dialToValue(dial, min, max, over) {
  if (over && dial > 100) return Number((max + ((over.value - max) * (dial - 100)) / (over.top - 100)).toPrecision(4));
  const t = dial / 100;
  const v = curved(min, max) ? min * (max / min) ** t : min + (max - min) * t;
  // Enough digits that every slider position gives its own value.
  return Number(Math.min(max, Math.max(min, v)).toPrecision(4));
}

export function valueToDial(value, min, max, over) {
  if (over && value > max) return Math.round(100 + ((value - max) / (over.value - max)) * (over.top - 100));
  const t = curved(min, max) ? Math.log(value / min) / Math.log(max / min) : (value - min) / (max - min);
  return Math.round(t * 100);
}

function signature(c) {
  if (c.positional) return `${c.name}(${c.positional})`;
  if (!c.params) return `${c.name}()`;
  return `${c.name}({ ${c.params.map((p) => p[0]).join(', ')} })`;
}

function paramLine([name, type, def, description]) {
  const parts = [type, def === null ? null : `default ${JSON.stringify(def)}`, description].filter(Boolean);
  return `    ${name}: ${parts.join('; ')}`;
}

// The catalogue as text for the assistant's instructions.
export function renderReference(paletteNames) {
  const lines = [];
  for (const group of ['Ink', 'Tools', 'Tank', 'Timeline', 'Helpers']) {
    lines.push(`${group}:`);
    for (const c of COMMANDS.filter((x) => x.group === group)) {
      lines.push(`  ${signature(c)}${c.returns ? ` returns ${c.returns}` : ''}: ${c.summary}`);
      for (const p of c.params || []) lines.push(paramLine(p));
    }
    lines.push('');
  }
  lines.push('Values:');
  for (const v of VALUES) lines.push(`  ${v.name}: ${v.summary}`);
  lines.push('', `Palette names: ${paletteNames.join(', ')}`);
  return lines.join('\n');
}
