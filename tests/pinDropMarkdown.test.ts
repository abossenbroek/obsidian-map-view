import * as leaflet from 'leaflet';
import { App, TFile } from 'obsidian';
import { FileMarker } from 'src/fileMarker';
import {
    appendPinToContent,
    buildEmbeddedListMapCodeBlock,
    deletePinInContent,
    detectGeoListRange,
    formatCoordinatePair,
    formatDefaultPinLabel,
    formatPinLine,
    normalizePinTags,
    parseInlinePinTail,
    replacePinInContent,
} from 'src/pinListUtils';
import { Query } from 'src/query';
import { describe, expect, it } from 'vitest';

describe('pinListUtils — Markdown pin-list formatting & parsing', () => {
    it('formats clean rounded coordinates, labels, tags, and notes', () => {
        expect(formatCoordinatePair(-26.51234567, 29.18765432)).toBe(
            '-26.512346,29.187654',
        );
        expect(
            formatPinLine({
                lat: -26.512345,
                lng: 29.187654,
                label: '17:14 [test]',
                tags: ['vantage', '#plume', 'tag:VANTAGE'],
                note: 'Gravel turnoff left\nstrong haze',
            }),
        ).toBe(
            '- [17:14 test](geo:-26.512345,29.187654) #vantage #plume Gravel turnoff left strong haze',
        );
        expect(normalizePinTags(['#a', 'tag:b', '  ', '#A'])).toEqual([
            '#a',
            '#b',
        ]);
    });

    it('generates default labels for time, sequential, and empty formats', () => {
        const d = new Date(2026, 11, 1, 7, 5, 0);
        expect(formatDefaultPinLabel('time', 3, d)).toBe('07:05');
        expect(formatDefaultPinLabel('sequential', 3, d)).toBe('Pin 4');
        expect(formatDefaultPinLabel('empty', 3, d)).toBe('');
    });

    it('parses adjacent inline #tags and plain-text notes without leaking into next geo link', () => {
        const line =
            '- [17:14](geo:-26.512,29.187) #vantage Gravel turnoff left #plume';
        const afterLink = line.indexOf(')') + 1;
        expect(parseInlinePinTail(line, afterLink)).toEqual({
            tags: ['#vantage', '#plume'],
            note: 'Gravel turnoff left',
        });

        const withDash = '- [17:14](geo:-26.512,29.187) — Ash dam overlook';
        expect(parseInlinePinTail(withDash, withDash.indexOf(')') + 1)).toEqual(
            {
                tags: [],
                note: 'Ash dam overlook',
            },
        );

        const twoPins =
            '- [A](geo:-26.5,29.1) first stop [B](geo:-26.6,29.2) second stop';
        expect(parseInlinePinTail(twoPins, twoPins.indexOf(')') + 1)).toEqual({
            tags: [],
            note: 'first stop',
        });
    });

    it('replaces and deletes pins safely even when earlier lines shifted', () => {
        const content = [
            '# Drive Log',
            '',
            '- [17:14](geo:-26.5123,29.1876) #vantage First stop',
            '- [17:29](geo:-26.5481,29.1422) Second stop',
        ].join('\n');

        // Pass a slightly stale hintLine (1 instead of 2) — still resolves cleanly!
        const updated = replacePinInContent(
            content,
            1,
            new leaflet.LatLng(-26.5123, 29.1876),
            {
                lat: -26.5125,
                lng: 29.1879,
                label: 'Turnoff',
                tags: ['#road'],
                note: 'Updated gravel turnoff',
            },
        );
        expect(updated).not.toBeNull();
        expect(updated?.lineIndex).toBe(2);
        expect(updated?.updatedContent.split('\n')[2]).toBe(
            '- [Turnoff](geo:-26.5125,29.1879) #road Updated gravel turnoff',
        );

        const deleted = deletePinInContent(
            updated?.updatedContent ?? '',
            2,
            new leaflet.LatLng(-26.5125, 29.1879),
        );
        expect(deleted).not.toBeNull();
        expect(deleted?.updatedContent).toBe(
            [
                '# Drive Log',
                '',
                '- [17:29](geo:-26.5481,29.1422) Second stop',
            ].join('\n'),
        );
    });

    it('appends pins tightly under a target heading or at note end', () => {
        const note = [
            '# Recon',
            '## Stops',
            '- [17:14](geo:-26.51,29.18) Stop 1',
            '',
            '## Notes',
            'Wind SW',
        ].join('\n');

        const underStops = appendPinToContent(
            note,
            '- [17:20](geo:-26.52,29.19) Stop 2',
            'Stops',
        );
        expect(underStops.insertedLine).toBe(3);
        expect(underStops.updatedContent.split('\n')[3]).toBe(
            '- [17:20](geo:-26.52,29.19) Stop 2',
        );
        expect(underStops.updatedContent.split('\n')[5]).toBe('## Notes');

        const atEnd = appendPinToContent(
            note + '\n\n',
            '- [17:30](geo:-26.53,29.2) Stop 3',
        );
        expect(
            atEnd.updatedContent.endsWith('- [17:30](geo:-26.53,29.2) Stop 3'),
        ).toBe(true);
    });

    it('detects a contiguous geo list and builds a heading-scoped listMode mapview block', () => {
        const lines = [
            '---',
            'locations:',
            '---',
            '## Drive Log — R546',
            '',
            '- [17:14](geo:-26.51,29.18) First',
            '- [17:29](geo:-26.54,29.14) Second',
            '',
            'Paragraph after list.',
        ];
        const detected = detectGeoListRange(lines, 6);
        expect(detected).toEqual({
            startLine: 5,
            endLine: 6,
            pinCount: 2,
            heading: 'Drive Log — R546',
        });

        const block = buildEmbeddedListMapCodeBlock({
            heading: detected?.heading,
            connectOrder: true,
            embeddedHeight: 300,
        });
        expect(block).toContain('```mapview');
        expect(block).toContain('"listMode":true');
        expect(block).toContain('"connectOrder":true');
        expect(block).toContain(
            'path:\\"$filename$\\" AND heading:\\"Drive Log — R546\\"',
        );
    });

    it('evaluates heading:"..." queries accurately against FileMarker.fileHeading', () => {
        const app = new App();
        const file = new TFile();
        file.path = 'Recon/Drive.md';
        file.name = 'Drive.md';
        file.basename = 'Drive';

        const m1 = new FileMarker(file, new leaflet.LatLng(-26.51, 29.18));
        m1.fileHeading = {
            heading: 'Drive Log — R546',
            level: 2,
            position: {
                start: { line: 3, col: 0, offset: 20 },
                end: { line: 3, col: 20, offset: 40 },
            },
        };
        const m2 = new FileMarker(file, new leaflet.LatLng(-26.55, 29.12));
        m2.fileHeading = {
            heading: 'Other Stops',
            level: 2,
            position: {
                start: { line: 10, col: 0, offset: 120 },
                end: { line: 10, col: 15, offset: 135 },
            },
        };

        const q = new Query(
            app,
            'path:"Recon/Drive.md" AND heading:"Drive Log — R546"',
        );
        expect(q.testLayer(m1)).toBe(true);
        expect(q.testLayer(m2)).toBe(false);
    });

    it('preserves second pin on multi-pin lines and strips trailing backslashes from labels', () => {
        const line =
            '- [A](geo:-26.5,29.1) first stop [B](geo:-26.6,29.2) second stop';
        const res = replacePinInContent(
            line,
            0,
            new leaflet.LatLng(-26.5, 29.1),
            {
                lat: -26.5001,
                lng: 29.1001,
                label: 'Alpha\\',
                note: 'updated first',
            },
            'A',
        );
        expect(res?.updatedContent).toBe(
            '- [Alpha](geo:-26.5001,29.1001) updated first [B](geo:-26.6,29.2) second stop',
        );
    });

    it('disambiguates nearby pins using expectedLabel when hintLine shifted', () => {
        const content = [
            'Inserted line above',
            '- [Pin A](geo:-26.5123,29.1876) first',
            '- [Pin B](geo:-26.51234,29.18764) second',
        ].join('\n');

        // Stale hintLine=1 points at Pin A (within ~6m of Pin B), but expectedLabel is 'Pin B'
        const res = replacePinInContent(
            content,
            1,
            new leaflet.LatLng(-26.51234, 29.18764),
            {
                lat: -26.51235,
                lng: 29.18765,
                label: 'Pin B edited',
                note: 'updated second',
            },
            'Pin B',
        );
        expect(res?.lineIndex).toBe(2);
        expect(res?.updatedContent.split('\n')[1]).toBe(
            '- [Pin A](geo:-26.5123,29.1876) first',
        );
        expect(res?.updatedContent.split('\n')[2]).toBe(
            '- [Pin B edited](geo:-26.51235,29.18765) updated second',
        );
    });

    it('ignores # comments inside fenced code blocks when detecting headings or appending pins', () => {
        const lines = [
            '## Real Stops',
            '```bash',
            '# Not a heading',
            'echo hi',
            '```',
            '- [17:14](geo:-26.51,29.18) Stop 1',
        ];
        const detected = detectGeoListRange(lines, 5);
        expect(detected?.heading).toBe('Real Stops');

        const appended = appendPinToContent(
            lines.join('\n'),
            '- [17:20](geo:-26.52,29.19) Stop 2',
            'Real Stops',
        );
        expect(appended.insertedLine).toBe(6);
        expect(appended.updatedContent.split('\n')[6]).toBe(
            '- [17:20](geo:-26.52,29.19) Stop 2',
        );
    });

    it('supports escaped double quotes inside heading:"..." queries', () => {
        const app = new App();
        const file = new TFile();
        file.path = 'Recon/Day1.md';
        file.name = 'Day1.md';
        file.basename = 'Day1';

        const m = new FileMarker(file, new leaflet.LatLng(-26.51, 29.18));
        m.fileHeading = {
            heading: 'Day "One" Stops',
            level: 2,
            position: {
                start: { line: 1, col: 0, offset: 0 },
                end: { line: 1, col: 20, offset: 20 },
            },
        };

        const block = buildEmbeddedListMapCodeBlock({
            heading: 'Day "One" Stops',
        });
        const match = block.match(/```mapview\n([\s\S]*?)\n```/);
        expect(match).toBeTruthy();
        const parsed = JSON.parse(match![1]) as {
            query: string;
            lock: boolean;
        };
        expect(parsed.lock).toBe(false);
        const query = new Query(
            app,
            parsed.query.replace('$filename$', file.path),
        );
        expect(query.testLayer(m)).toBe(true);
    });

    it('detects tag changes in FileMarker.isSame()', () => {
        const file = new TFile();
        file.path = 'Recon/Drive.md';
        file.name = 'Drive.md';
        file.basename = 'Drive';

        const a = new FileMarker(file, new leaflet.LatLng(-26.51, 29.18));
        a.fileLine = 2;
        a.inlineTags = ['#vantage'];
        a.tags = ['#vantage', '#fieldwork'];

        const b = new FileMarker(file, new leaflet.LatLng(-26.51, 29.18));
        b.fileLine = 2;
        b.inlineTags = ['#vantage', '#plume'];
        b.tags = ['#vantage', '#plume', '#fieldwork'];

        expect(a.isSame(b)).toBe(false);
    });
});
