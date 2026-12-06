import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Writable } from "node:stream";
import PDFDocument from "pdfkit";
import SVGtoPDF from "svg-to-pdfkit";
import { afterEach, describe, expect, it, vi } from "vitest";
import { COMPACT_SONGBOOK_FIT_AREA, SONGBOOK_FIT_AREA, type SongbookTheme } from "../types/formattingProfile";
import { createSongBook } from "./createSongBook";
import { POINTS_PER_CM } from "./lib/pdfPreview";
import type { Section } from "./lib/pdfGeneration";

vi.mock("svg-to-pdfkit", () => ({
  default: vi.fn(),
}));

vi.mock("./lib/sharedFonts", async (importOriginal) => ({
  ...await importOriginal<typeof import("./lib/sharedFonts")>(),
  loadTextFonts: () => Promise.resolve([]),
}));

const robotoMedium = readFileSync(resolve(process.cwd(), "public/Roboto-Medium.ttf"));
const robotoBold = readFileSync(resolve(process.cwd(), "public/Roboto-Bold.ttf"));

function setupSongbookEnv(svgUrls: Record<string, string>) {
  const data: Buffer[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _encoding, done) {
      data.push(chunk);
      done();
    },
  });
  const link = { href: "", download: "", click: vi.fn(), remove: vi.fn() };
  vi.stubGlobal("window", {
    PDFDocument,
    blobStream: () => Object.assign(stream, { toBlobURL: () => "blob:songbook" }),
    URL: { revokeObjectURL: vi.fn() },
  });
  vi.stubGlobal("document", { createElement: () => link, body: { appendChild: vi.fn() } });
  vi.stubGlobal("fetch", vi.fn((url: string) => {
    if (url === "/Roboto-Medium.ttf") {
      return Promise.resolve(new Response(robotoMedium));
    }
    if (url === "/Roboto-Bold.ttf") {
      return Promise.resolve(new Response(robotoBold));
    }
    if (url in svgUrls) {
      return Promise.resolve(new Response(svgUrls[url]));
    }
    return Promise.reject(new Error(`Unexpected fetch: ${url}`));
  }));
  return { link, data };
}

function makeSections(svgPages: string[]): Section[] {
  return [
    {
      title: "Frevo",
      scores: [
        {
          index: 7,
          deleted: false,
          score: {
            id: "score-1",
            title: "Vassourinhas",
            composer: "Matias da Rocha",
            sub: "Trecho da letra",
            tags: [],
            collectionId: "col-1",
            deleted: false,
          } as unknown as Section["scores"][number]["score"],
          revision: {
            id: "rev-1",
            parts: [
              {
                instrument: "trompete",
                svg: svgPages,
              },
            ],
          } as unknown as Section["scores"][number]["revision"],
        },
      ],
    },
  ];
}

afterEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("COMPACT_SONGBOOK_FIT_AREA", () => {
  it("provides 172.0 x 108.0 mm (+10.0% vertical room over classic)", () => {
    expect(COMPACT_SONGBOOK_FIT_AREA).toEqual({ widthMm: 172.0, heightMm: 108.0 });
    const verticalRatio = COMPACT_SONGBOOK_FIT_AREA.heightMm / SONGBOOK_FIT_AREA.heightMm;
    expect(verticalRatio).toBeGreaterThanOrEqual(1.099);
    expect(verticalRatio).toBeLessThanOrEqual(1.101);
  });
});

describe("createSongBook theme", () => {
  const svgMarkup = "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 172 108\"><path d=\"M0 0L10 10\"/></svg>";

  it.each<[SongbookTheme | undefined, string]>([
    [undefined, "classic (default)"],
    ["classic", "classic (explicit)"],
  ])("renders classic layout when theme is %s", async (theme) => {
    setupSongbookEnv({ "/part-1.svg": svgMarkup });
    const textSpy = vi.spyOn(PDFDocument.prototype, "text");
    const rectSpy = vi.spyOn(PDFDocument.prototype, "rect");
    const roundedRectSpy = vi.spyOn(PDFDocument.prototype, "roundedRect");

    await createSongBook({
      title: "Carnaval 2026",
      instrument: "trompete",
      sections: makeSections(["/part-1.svg"]),
      coverImageUrl: "",
      backSheetPageNumber: false,
      carnivalMode: false,
      antiAssedioPages: false,
      ...(theme ? { theme } : {}),
    });

    const labels = textSpy.mock.calls.map(([label]) => label);
    expect(labels).toContain("TRECHO DA LETRA");
    expect(labels).toContain("MATIAS DA ROCHA");
    expect(labels).toContain("FREVO   7");

    // Classic draws both the subtitle bar and score border rectangles, no pill
    expect(rectSpy).toHaveBeenCalledWith(
      0.44 * POINTS_PER_CM,
      2.55 * POINTS_PER_CM,
      17.17 * POINTS_PER_CM,
      9.82 * POINTS_PER_CM,
    );
    expect(roundedRectSpy).not.toHaveBeenCalled();

    expect(vi.mocked(SVGtoPDF).mock.calls.map((call) => call.slice(1))).toEqual([
      [
        svgMarkup,
        0.44 * POINTS_PER_CM,
        2.55 * POINTS_PER_CM,
        expect.objectContaining({
          width: (SONGBOOK_FIT_AREA.widthMm / 10 - 0.15) * POINTS_PER_CM,
          height: (SONGBOOK_FIT_AREA.heightMm / 10) * POINTS_PER_CM,
        }),
      ],
    ]);
  });

  it("renders compact header pill, clean footer, and fits SVG into COMPACT_SONGBOOK_FIT_AREA", async () => {
    setupSongbookEnv({ "/part-1.svg": svgMarkup, "/part-2.svg": svgMarkup });
    const textSpy = vi.spyOn(PDFDocument.prototype, "text");
    const rectSpy = vi.spyOn(PDFDocument.prototype, "rect");
    const roundedRectSpy = vi.spyOn(PDFDocument.prototype, "roundedRect");

    await createSongBook({
      title: "Carnaval 2026",
      instrument: "trompete",
      sections: makeSections(["/part-1.svg", "/part-2.svg"]),
      coverImageUrl: "",
      backSheetPageNumber: false,
      carnivalMode: false,
      antiAssedioPages: false,
      theme: "compact",
    });

    const labels = textSpy.mock.calls.map(([label]) => label);
    expect(labels).toContain("VASSOURINHAS");
    expect(labels).toContain("7");
    expect(labels).toContain("TROMPETE");
    expect(labels).toContain("página 1/2");
    expect(labels).toContain("página 2/2");

    // Redundant classic chrome is omitted
    expect(labels).not.toContain("TRECHO DA LETRA");
    expect(labels).not.toContain("MATIAS DA ROCHA");
    expect(labels).not.toContain("FREVO   7");
    expect(rectSpy).not.toHaveBeenCalled();
    expect(roundedRectSpy).toHaveBeenCalledTimes(2);

    expect(vi.mocked(SVGtoPDF).mock.calls.map((call) => call.slice(1))).toEqual([
      [
        svgMarkup,
        0.4 * POINTS_PER_CM,
        1.5 * POINTS_PER_CM,
        expect.objectContaining({
          width: (COMPACT_SONGBOOK_FIT_AREA.widthMm / 10) * POINTS_PER_CM,
          height: (COMPACT_SONGBOOK_FIT_AREA.heightMm / 10) * POINTS_PER_CM,
        }),
      ],
      [
        svgMarkup,
        0.4 * POINTS_PER_CM,
        1.5 * POINTS_PER_CM,
        expect.objectContaining({
          width: (COMPACT_SONGBOOK_FIT_AREA.widthMm / 10) * POINTS_PER_CM,
          height: (COMPACT_SONGBOOK_FIT_AREA.heightMm / 10) * POINTS_PER_CM,
        }),
      ],
    ]);
  });
});
