// Step 5 check: subtitle parsers (SRT, WebVTT, ASS) and timeline mapping.
import {
  activeCuesAt,
  mainTimeAtOutput,
  mapCuesToTimeline,
  parseAssCues,
  parseSrt,
  parseSubtitleData,
  parseVtt,
} from '../../packages/client/dist/subtitle-parse.js';
import { drawTextCues } from '../../packages/client/dist/subtitle-render.js';

let failures = 0;
function check(label, cond, extra = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${label}${extra ? ` — ${extra}` : ''}`);
  if (!cond) failures++;
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ---- SRT ----
{
  const srt =
    '\uFEFF1\r\n00:00:00,500 --> 00:00:02,500\r\nHello <i>world</i> &amp; all\r\n\r\n' +
    '2\r\n00:00:02.500 --> 00:00:04.000 X1:10 X2:20\r\nline one\r\nline two\r\n\r\n' +
    '3\r\n00:00:05,000 --> 00:00:04,000\r\nbad range\r\n\r\n' +
    '4\r\n00:00:06,000 --> 00:00:07,250\r\n   \r\n';
  const cues = parseSrt(srt);
  check('SRT parses two valid cues', cues.length === 2, JSON.stringify(cues));
  check(
    'SRT cue 0 times, inline tags and entities',
    cues[0]?.start === 0.5 && cues[0]?.end === 2.5 && cues[0]?.text === 'Hello world & all' && cues[0]?.index === 0,
  );
  check(
    'SRT cue 1 dot millis, coordinates ignored, multiline',
    cues[1]?.start === 2.5 && cues[1]?.end === 4 && cues[1]?.text === 'line one\nline two' && cues[1]?.index === 1,
  );
}

// ---- VTT ----
{
  const vtt =
    'WEBVTT - title\n\nSTYLE\n::cue { color: red }\n\nNOTE ignored\ncomment\n\n' +
    'cue-id-1\n00:00:01.000 --> 00:00:02.500 align:start position:10%\n<v Speaker>Hi</v> <c.yellow>there</c>\n\n' +
    '01:02:03.004 --> 01:02:04.005\nlate cue\n' +
    'second line\n\n' +
    'note-inline\n60:00.000 --> 61:00.000\nbad minute\n';
  const cues = parseVtt(vtt);
  check('VTT parses two valid cues', cues.length === 2, JSON.stringify(cues));
  check('VTT reads align and position', cues[0]?.align === 'start' && cues[0]?.position?.value === 10);
  check(
    'VTT cue 0 id/settings/tags',
    cues[0]?.start === 1 && cues[0]?.end === 2.5 && cues[0]?.text === 'Hi there' && cues[0]?.index === 0,
  );
  check(
    'VTT cue 1 hours and multiline',
    Math.abs((cues[1]?.start ?? 0) - 3723.004) < 1e-6 &&
      Math.abs((cues[1]?.end ?? 0) - 3724.005) < 1e-6 &&
      cues[1]?.text === 'late cue\nsecond line',
  );
}

// ---- WebVTT placement on the subtitle canvas ----
{
  const cue = (settings, text) => parseVtt('WEBVTT\n\n00:01.000 --> 00:02.000 ' + settings + '\n' + text)[0];
  const draws = [];
  const ctx = {
    measureText(text) { return { width: text.length * 5 }; },
    strokeText() {},
    fillText(text, x, y) { draws.push([text, this.textAlign, x, y]); },
  };
  const draw = (...cues) => {
    draws.length = 0;
    drawTextCues(ctx, 200, 100, cues, { fontSize: 0.1, lineHeight: 1, maxWidth: 0.8, bottomMargin: 0.1 });
    return draws;
  };
  check(
    'VTT explicit lines are independent of bottom-stacked defaults',
    eq(draw(cue('', 'a'), cue('line:0 align:end', 'b'), cue('line:auto', 'c')),
      [['a', 'center', 100, 70], ['b', 'right', 180, 0], ['c', 'center', 100, 80]]),
  );
  check(
    'VTT percentage position and fractional line',
    eq(draw(cue('position:20% line:12.5% align:start', 'a')), [['a', 'left', 40, 12.5]]),
  );
  check(
    'VTT automatic lines move above occupied rows',
    eq(draw(cue('line:-2', 'fixed'), cue('', 'automatic')),
      [['fixed', 'center', 100, 80], ['automatic', 'center', 100, 70]]),
  );
  check(
    'VTT logical alignment follows each cue, including after punctuation and digits',
    eq(draw(cue('align:start', '123 שלום'), cue('align:start', 'Hello'), cue('align:end', '...مرحبا')),
      [['123 שלום', 'right', 180, 60], ['Hello', 'left', 20, 70], ['...مرحبا', 'left', 20, 80]]),
  );
  check(
    'VTT endpoint positions keep short words visible at the requested edge',
    eq(draw(cue('position:0%', 'ab'), cue('position:100%', 'cd')),
      [['ab', 'center', 5, 70], ['cd', 'center', 195, 80]]),
  );
  const phrase = 'aa bb cc dd ee ff gg hh ii jj kk';
  check(
    'VTT edge wrapping widens the box before text falls below the canvas',
    ['0%', '100%'].every((position) => {
      const rows = draw(cue('position:' + position, phrase));
      return rows.map(([text]) => text).join(' ') === phrase && rows.every(([, , , y]) => y >= 0 && y <= 90);
    }),
  );
  check(
    'VTT negative lines count from the bottom and keep multiline text visible',
    eq(draw(cue('line:-1 align:right', 'a\nb')), [['a', 'right', 180, 80], ['b', 'right', 180, 90]]),
  );
  check(
    'VTT line and position anchors move the whole cue box',
    eq(draw(cue('line:50%,center position:85%,line-right align:left', 'a\nb')),
      [['a', 'left', 10, 40], ['b', 'left', 10, 50]]),
  );
  check(
    'VTT ignores bad settings individually and clamps out-of-frame lines',
    eq(draw(cue('line:99 line:1.5 position:110% align:bad', 'x')), [['x', 'center', 100, 90]]) &&
      eq(draw(cue('line:-1% align:left position:20px', 'y')), [['y', 'left', 20, 80]]),
  );
}

// ---- ASS ----
{
  const ass = [
    '[Script Info]',
    'ScriptType: v4.00+',
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    'Comment: 0,0:00:00.10,0:00:00.90,Default,,0,0,0,,ignored comment',
    'Dialogue: 0,0:00:00.50,0:00:02.50,Default,,0,0,0,,{\\an8}CUE1, with comma',
    'Dialogue: 0,0:00:02.50,0:00:04.50,Default,,0,0,0,,line\\Ntwo {\\b1}bold{\\b0} line',
    'Dialogue: 0,0:00:04.50,0:00:06.00,Default,,0,0,0,,{\\p1}m 0 0 l 10 0 10 10',
    'Dialogue: 0,0:00:10.00,0:00:11.00,Default,,0,0,0,,{\\c&H00FFFF&}CUE3 ğüşiöç',
    '',
  ].join('\r\n');
  const cues = parseAssCues(ass);
  check('ASS extracts three text cues', cues.length === 3, JSON.stringify(cues));
  check('ASS cue 0 tags removed, comma kept', cues[0]?.start === 0.5 && cues[0]?.end === 2.5 && cues[0]?.text === 'CUE1, with comma');
  check('ASS cue 1 \\N and tags', cues[1]?.text === 'line\ntwo bold line');
  check('ASS cue 2 Turkish text', cues[2]?.start === 10 && cues[2]?.end === 11 && cues[2]?.text === 'CUE3 ğüşiöç');
  check(
    'parseSubtitleData picks parser by format',
    parseSubtitleData('srt', '1\n00:00:00,000 --> 00:00:01,000\nx\n')[0]?.text === 'x' &&
      parseSubtitleData('vtt', 'WEBVTT\n\n00:01.000 --> 00:02.000\ny\n')[0]?.text === 'y' &&
      parseSubtitleData('ass', '[Events]\nDialogue: 0,0:00:00.00,0:00:01.00,D,,0,0,0,,z')[0]?.text === 'z',
  );
}

// ---- Timeline mapping ----
{
  const timeline = [
    { index: 0, sourceId: 'main', start: 0, end: 10, in: 0, kind: 'main' },
    { index: 1, sourceId: 'clip', start: 10, end: 13, in: 0, kind: 'insert' },
    { index: 2, sourceId: 'main', start: 13, end: 23, in: 10, kind: 'main' },
  ];
  const cues = [
    { start: 1, end: 2, text: 'one', index: 0 },
    { start: 9, end: 11, text: 'spans insert', index: 1 },
    { start: 12, end: 14, text: 'after', index: 2 },
    { start: 10.5, end: 11.5, text: 'resumes after insert', index: 3 },
  ];
  const mapped = mapCuesToTimeline(cues, timeline);
  const positioned = parseVtt('WEBVTT\n\n00:09.000 --> 00:11.000 line:2 align:left position:30%\ntext');
  const parts = mapCuesToTimeline(positioned, timeline);
  check(
    'VTT settings survive both sides of an insert',
    parts.length === 2 && parts.every((c) => c.line?.value === 2 && c.align === 'left' && c.position?.value === 30),
  );
  check('mapping splits the spanning cue', mapped.length === 5, JSON.stringify(mapped));
  check('cue before insert unchanged', mapped[0]?.start === 1 && mapped[0]?.end === 2 && mapped[0]?.index === 0);
  check(
    'spanning cue part 1',
    mapped[1]?.start === 9 && mapped[1]?.end === 10 && mapped[1]?.index === 1 && mapped[1]?.text === 'spans insert',
  );
  check(
    'spanning cue part 2 shifted by insert',
    mapped[2]?.start === 13 && mapped[2]?.end === 14 && mapped[2]?.index === 1,
  );
  check(
    'cue after insert shifted by 3s',
    mapped[4]?.start === 15 && mapped[4]?.end === 17 && mapped[4]?.index === 2,
  );
  check(
    'main cue after insert point plays after the insert',
    mapped[3]?.start === 13.5 && mapped[3]?.end === 14.5 && mapped[3]?.index === 3,
  );
  check('main time before insert', mainTimeAtOutput(timeline, 5) === 5);
  check('main time during insert is null', mainTimeAtOutput(timeline, 11) === null);
  check('main time after insert', mainTimeAtOutput(timeline, 14) === 11);
  check('active cues at output time', eq(activeCuesAt(mapped, 13.5).map((c) => c.index), [1, 3]));
  check('active cue end is exclusive', activeCuesAt(mapped, 2).length === 0);
  check('no timeline returns copy of cues', mapCuesToTimeline(cues, []).length === 4);
}

console.log(failures === 0 ? 'ALL PASS' : `${failures} FAIL`);
process.exit(failures === 0 ? 0 : 1);
