import { parseVttTimestamp, parseWebVtt } from '../src/webvtt';

describe('parseVttTimestamp', () => {
  test.each([
    ['00:01.500', 1500],
    ['01:02.003', 62003],
    ['1:00:00.000', 3600000],
    ['00:00:05,25', 5250],
    ['00:07.5', 7500],
    ['00:07', 7000]
  ])('%s is %p ms', (timestamp, expected) => {
    expect(parseVttTimestamp(timestamp)).toBe(expected);
  });
});

describe('parseWebVtt', () => {
  test('parses captions with ids, multiple lines, settings and CRLF line endings', () => {
    const vtt = [
      'WEBVTT - Intro',
      '',
      'NOTE this is a comment',
      'spanning lines',
      '',
      'STYLE',
      '::cue { color: yellow }',
      '',
      'greeting',
      '00:00.000 --> 00:02.400 align:start',
      'Welcome back!',
      '',
      '00:02.600 --> 00:00:05.000',
      'Two lines',
      'of text',
      ''
    ].join('\r\n');
    expect(parseWebVtt(vtt)).toEqual([
      { data: 'greeting', endMs: 2400, startMs: 0, text: 'Welcome back!' },
      { endMs: 5000, startMs: 2600, text: 'Two lines\nof text' }
    ]);
  });

  test('skips blocks without a valid timing line or with end before start', () => {
    const vtt = 'WEBVTT\n\nno timing here\n\n00:05.000 --> 00:04.000\nbackwards\n\nREGION\nid:x';
    expect(parseWebVtt(vtt)).toEqual([]);
  });

  test('returns nothing for an empty file', () => {
    expect(parseWebVtt('')).toEqual([]);
  });

  test('a cue that follows another without a blank line is its own cue, as in browsers', () => {
    const vtt = 'WEBVTT\n\nfirst\n00:01.000 --> 00:02.000\nOne\n00:03.000 --> 00:04.000\nTwo\n';
    expect(parseWebVtt(vtt)).toEqual([
      { data: 'first', endMs: 2000, startMs: 1000, text: 'One' },
      { endMs: 4000, startMs: 3000, text: 'Two' }
    ]);
  });

  test('a cue directly under the header has no identifier', () => {
    expect(parseWebVtt('WEBVTT\n00:01.000 --> 00:02.000\nHi')).toEqual([
      { endMs: 2000, startMs: 1000, text: 'Hi' }
    ]);
    expect(
      parseWebVtt('\uFEFFWEBVTT - Title\nKind: captions\n00:01.000 --> 00:02.000\nHi')
    ).toEqual([{ endMs: 2000, startMs: 1000, text: 'Hi' }]);
  });

  test('an identifier that only starts with NOTE, STYLE or REGION belongs to a cue', () => {
    const vtt =
      'WEBVTT\n\nNOTE-1\n00:01.000 --> 00:02.000\nHi\n\nSTYLE guide\n00:03.000 --> 00:04.000\nYo';
    expect(parseWebVtt(vtt).map((cue) => [cue.data, cue.text])).toEqual([
      ['NOTE-1', 'Hi'],
      ['STYLE guide', 'Yo']
    ]);
  });

  test('a timing line inside a comment starts a cue, and a bad timing line drops its block', () => {
    const vtt = [
      'WEBVTT',
      '',
      'NOTE',
      'the next line is not part of this comment',
      '00:01.000 --> 00:02.000',
      'Shown',
      '',
      'broken',
      'soon --> later',
      'Not shown'
    ].join('\n');
    expect(parseWebVtt(vtt)).toEqual([{ endMs: 2000, startMs: 1000, text: 'Shown' }]);
  });

  test('keeps the text as written: tags and entities are not interpreted', () => {
    const vtt = 'WEBVTT\n\n00:01.000 --> 00:02.000\n<v Ana>Fish &amp; <i>chips</i>';
    expect(parseWebVtt(vtt)[0]?.text).toBe('<v Ana>Fish &amp; <i>chips</i>');
  });

  test('parses a file without the WEBVTT header line', () => {
    expect(parseWebVtt('00:01.000 --> 00:02.000\nHi')).toEqual([
      { endMs: 2000, startMs: 1000, text: 'Hi' }
    ]);
  });
});
