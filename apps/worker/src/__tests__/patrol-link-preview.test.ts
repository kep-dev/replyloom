import { PhotonImage } from "@cf-wasm/photon/node";
import { generateWAMessageContent } from "@whiskeysockets/baileys";
import { imageSize } from "image-size";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assertSafeOutboundUrlWithDns } from "../security";
import { patrolLinkPreview } from "../session/patrol-link-preview";
import { patrolThumbnails } from "../session/patrol-thumbnail";

vi.mock("../security", () => ({ assertSafeOutboundUrlWithDns: vi.fn() }));
vi.mock("../session/patrol-thumbnail", () => ({ patrolThumbnails: vi.fn() }));
vi.mock("@cf-wasm/photon/workerd", () => import("@cf-wasm/photon/node"));

const host = "patrol.example.com";
const secondHost = "patrol.example.org";
const report = "https://" + host + "/result/42?signature=" + "a".repeat(64);
const photo = "https://erp.example.com/storage/123/patrol%20photo.jpg";
const bucketA = "pub-" + "a1".repeat(16) + ".r2.dev";
const bucketB = "pub-" + "b2".repeat(16) + ".r2.dev";
const r2PhotoA = `https://${bucketA}/123/patrol.jpg`;
const r2PhotoB = `https://${bucketB}/456/patrol.webp`;
const text = "Laporan patroli\n" + report;
const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
const html = () => new Response("<html></html>", { headers: { "content-type": "text/html; charset=utf-8" } });
const image = (bytes = jpeg) => new Response(bytes, { headers: { "content-type": "image/jpeg" } });

function mockReport(imageUrl: string) {
  // Node Vitest does not expose Workers' HTMLRewriter.
  vi.stubGlobal("HTMLRewriter", class {
    on(selector: string, handler: {
      text?: (chunk: { text: string }) => void;
      element?: (element: { getAttribute: (name: string) => string | null }) => void;
    }) {
      if (selector === "head title") handler.text?.({ text: "Hasil Patroli - Area A &amp; B" });
      if (selector === "button.photo-button[data-photo-url]") handler.element?.({
        getAttribute: name => name === "data-photo-url" ? imageUrl : null,
      });
      return this;
    }
    transform(response: Response) { return response; }
  });
}

beforeEach(() => {
  vi.mocked(assertSafeOutboundUrlWithDns).mockResolvedValue({ ok: true, url: new URL(report), resolvedIps: [] });
  vi.mocked(patrolThumbnails).mockReturnValue({
    small: Buffer.from(jpeg), large: { jpeg: Buffer.from(jpeg), width: 800, height: 600 },
  });
  mockReport(photo);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("patrol link preview", () => {
  it("includes the JPEG and title in the Baileys message while retaining the signed link", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(html())
      .mockResolvedValueOnce(new Response(new Uint8Array(80 * 1024), { headers: { "content-type": "image/jpeg" } }));
    vi.stubGlobal("fetch", fetch);

    const linkPreview = await patrolLinkPreview(text, host);
    const message = await generateWAMessageContent({ text, linkPreview }, { upload: vi.fn() });
    expect(message.extendedTextMessage).toMatchObject({
      title: "Hasil Patroli - Area A & B",
      matchedText: report,
      text,
      jpegThumbnail: Buffer.from(jpeg),
    });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([report, photo]);
    expect(vi.mocked(assertSafeOutboundUrlWithDns).mock.calls.map(([url]) => url)).toEqual([report, photo]);
    expect(patrolThumbnails).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][1].redirect).toBe("manual");
    expect(fetch.mock.calls[1][1].signal).toBe(fetch.mock.calls[0][1].signal);
  });

  it.each([
    [host, photo, photo],
    [host, "/storage/123/patrol.png", `https://${host}/storage/123/patrol.png`],
    [host, r2PhotoA, r2PhotoA],
    [host, r2PhotoB, r2PhotoB],
    [secondHost, r2PhotoB, r2PhotoB],
  ])("supports %s with photo %s under the same host allowlist", async (reportHost, imageUrl, expectedUrl) => {
    const reportUrl = report.replace(host, reportHost);
    mockReport(imageUrl);
    const fetch = vi.fn().mockResolvedValueOnce(html()).mockResolvedValueOnce(image());
    vi.stubGlobal("fetch", fetch);

    const preview = await patrolLinkPreview(reportUrl, `${host}, ${secondHost}`);
    expect(preview).toMatchObject({ "canonical-url": reportUrl, "matched-text": reportUrl });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([reportUrl, expectedUrl]);
    expect(vi.mocked(assertSafeOutboundUrlWithDns).mock.calls.map(([url]) => url))
      .toEqual(expectedUrl.startsWith(`https://${reportHost}/`) ? [reportUrl] : [reportUrl, expectedUrl]);
  });

  it("generates and uploads an 800px R2 thumbnail and retains the 320px JPEG and signed link", async () => {
    const { patrolThumbnails: realThumbnails } = await vi.importActual<{ patrolThumbnails: typeof patrolThumbnails }>(
      "../session/patrol-thumbnail",
    );
    vi.mocked(patrolThumbnails).mockImplementationOnce(realThumbnails);
    const source = new PhotonImage(new Uint8Array(960 * 480 * 4).fill(255), 960, 480);
    let bytes: Uint8Array<ArrayBuffer>;
    try {
      bytes = new Uint8Array(source.get_bytes_jpeg(90));
    } finally {
      source.free();
    }
    mockReport(r2PhotoA);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(html()).mockResolvedValueOnce(image(bytes)));
    const upload = vi.fn().mockResolvedValue({
      mediaUrl: "https://cdn.example.com/thumbnail",
      directPath: "/thumbnail",
    });
    const linkPreview = await patrolLinkPreview(text, host, upload);
    const message = await generateWAMessageContent({ text, linkPreview }, { upload: vi.fn() });
    expect(upload).toHaveBeenCalledTimes(1);
    expect(upload).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ timeoutMs: 3_000 }));
    expect(patrolThumbnails).toHaveBeenCalledTimes(1);
    expect(message.extendedTextMessage).toMatchObject({
      text,
      matchedText: report,
      thumbnailDirectPath: "/thumbnail",
      thumbnailWidth: 800,
      thumbnailHeight: 400,
      mediaKey: expect.any(Uint8Array),
      thumbnailEncSha256: expect.any(Uint8Array),
    });
    expect(imageSize(message.extendedTextMessage!.jpegThumbnail!)).toMatchObject({ type: "jpg", width: 320, height: 160 });
    expect(message.imageMessage).toBeNull();
  });

  it("keeps the compact preview when uploading the large thumbnail fails", async () => {
    mockReport(r2PhotoA);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(html()).mockResolvedValueOnce(image()));
    const upload = vi.fn().mockRejectedValue(new Error("upload failed"));
    const preview = await patrolLinkPreview(text, host, upload);
    expect(preview?.jpegThumbnail).toEqual(Buffer.from(jpeg));
    expect(preview?.highQualityThumbnail).toBeUndefined();
  });

  it("keeps the compact preview when the large-preview deadline expires", async () => {
    mockReport(r2PhotoA);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(html()).mockResolvedValueOnce(image()));
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout")
      .mockReturnValueOnce(new AbortController().signal)
      .mockReturnValueOnce(deadline.signal);
    const upload = vi.fn(async () => {
      deadline.abort();
      return { mediaUrl: "https://cdn.example.com/thumbnail", directPath: "/thumbnail" };
    });
    const preview = await patrolLinkPreview(text, host, upload);
    expect(timeout).toHaveBeenCalledWith(6_000);
    expect(upload).toHaveBeenCalledTimes(1);
    expect(preview?.jpegThumbnail).toEqual(Buffer.from(jpeg));
    expect(preview?.highQualityThumbnail).toBeUndefined();
  });

  it.each([undefined, "", "other.example.com"])("skips fetches when the report host is disabled (%s)", async hosts => {
    mockReport(r2PhotoA);
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    expect(await patrolLinkPreview(text, hosts)).toBeNull();
    expect(assertSafeOutboundUrlWithDns).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    report.split("?")[0],
    report.replace("a".repeat(64), "invalid"),
    report + "&signature=" + "b".repeat(64),
    r2PhotoA,
  ])("ignores URLs without an authorized signed report (%s)", async url => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    expect(await patrolLinkPreview(url, host)).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("ignores a valid R2 URL in the message when the report supplies no photo", async () => {
    mockReport("");
    const fetch = vi.fn().mockResolvedValueOnce(html());
    vi.stubGlobal("fetch", fetch);
    expect(await patrolLinkPreview(`${text}\n${r2PhotoA}`, host)).toBeNull();
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([report]);
  });

  it.each([
    photo.replace("/storage/", "/admin/"),
    photo.replace("erp.example.com", "erp.example.com.attacker.test"),
    photo.replace("/storage/123/", "/storage%2f123%2f"),
    photo.replace("/123/", "/123/skip/../"),
    "https:../storage/123/patrol.jpg",
    r2PhotoA.replace(bucketA, `${bucketA}.attacker.test`),
    r2PhotoA.replace(bucketA, `sub.${bucketA}`),
    r2PhotoA.replace(bucketA, `${bucketA}.`),
    r2PhotoA.replace(bucketA, "r2.dev"),
    r2PhotoA.replace(bucketA, "other.r2.dev"),
    r2PhotoA.replace(bucketA, bucketA.replace("a1", "z1")),
    r2PhotoA.replace(bucketA, bucketA.replace("a1", "a")),
    r2PhotoA.replace(bucketA, bucketA.replace("a1", "aaa")),
    r2PhotoA.replace(bucketA, "cdn.example.com"),
    r2PhotoA.replace(bucketA, "account.r2.cloudflarestorage.com"),
    r2PhotoA.replace(bucketA, host),
    r2PhotoA.replace("/123/", "/storage/123/"),
    r2PhotoA.replace("/123/", "/123abc/"),
    r2PhotoA.replace("/123/", "/123/subfolder/"),
    r2PhotoA.replace("/123/", "/123/skip/../"),
    r2PhotoA.replace("/123/", "/123/%2e/"),
    r2PhotoA.replace("/123/", "/123/skip/.%2E/"),
    r2PhotoA.replace("/123/", "/123%2f"),
    r2PhotoA.replace("patrol", "other%5Cpatrol"),
    r2PhotoA.replace("patrol", "other\\patrol"),
    r2PhotoA.replace("patrol", "other%252fpatrol"),
    r2PhotoA.replace("patrol", "patrol%GG"),
    r2PhotoA.replace("patrol", "patrol%C0%AF"),
    r2PhotoA.replace(".jpg", ".gif"),
    r2PhotoA.replace("https://", "http://"),
    r2PhotoA.replace("https://", "https://user:password@"),
    r2PhotoA.replace("https://", "https://@"),
    r2PhotoA.replace(bucketA, `${bucketA}:8443`),
    r2PhotoA + "?token=example",
    r2PhotoA + "#photo",
    r2PhotoA + "?",
    r2PhotoA + "#",
  ])("rejects unsafe photo URLs before resolving or fetching them (%s)", async imageUrl => {
    mockReport(imageUrl);
    const fetch = vi.fn().mockResolvedValueOnce(html());
    vi.stubGlobal("fetch", fetch);
    expect(await patrolLinkPreview(text, host)).toBeNull();
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([report]);
    expect(assertSafeOutboundUrlWithDns).toHaveBeenCalledTimes(1);
  });

  it("blocks an authorized report that fails the DNS guard before fetching HTML", async () => {
    vi.mocked(assertSafeOutboundUrlWithDns).mockResolvedValueOnce({ ok: false, error: "Reserved IP" });
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    expect(await patrolLinkPreview(text, host)).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("blocks an R2 origin that resolves to a private address", async () => {
    const { assertSafeOutboundUrlWithDns: checkDns } = await vi.importActual<{
      assertSafeOutboundUrlWithDns: typeof assertSafeOutboundUrlWithDns;
    }>("../security");
    const dnsFetch = vi.fn(async (input: RequestInfo | URL) => {
      const type = new URL(String(input)).searchParams.get("type");
      return Response.json({ Status: 0, Answer: type === "A" ? [{ type: 1, TTL: 300, data: "10.0.0.1" }] : [] });
    });
    vi.mocked(assertSafeOutboundUrlWithDns).mockResolvedValueOnce({ ok: true, url: new URL(report), resolvedIps: [] })
      .mockImplementationOnce((url, options) => checkDns(url, { ...options, dnsFetch }));
    mockReport(r2PhotoA);
    const fetch = vi.fn().mockResolvedValueOnce(html());
    vi.stubGlobal("fetch", fetch);
    expect(await patrolLinkPreview(text, host)).toBeNull();
    expect(assertSafeOutboundUrlWithDns).toHaveBeenNthCalledWith(2, r2PhotoA, { timeoutMs: 1_000 });
    expect(dnsFetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([report]);
  });

  it("does not follow a report redirect", async () => {
    mockReport(r2PhotoA);
    const fetch = vi.fn().mockResolvedValueOnce(Response.redirect(r2PhotoA));
    vi.stubGlobal("fetch", fetch);
    expect(await patrolLinkPreview(text, host)).toBeNull();
    expect(fetch).toHaveBeenCalledExactlyOnceWith(report, expect.objectContaining({ redirect: "manual" }));
  });

  it("does not follow an R2 photo redirect", async () => {
    mockReport(r2PhotoA);
    const fetch = vi.fn().mockResolvedValueOnce(html()).mockResolvedValueOnce(Response.redirect(r2PhotoB));
    vi.stubGlobal("fetch", fetch);
    expect(await patrolLinkPreview(text, host)).toBeNull();
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([report, r2PhotoA]);
    expect(fetch).toHaveBeenNthCalledWith(2, r2PhotoA, expect.objectContaining({ redirect: "manual" }));
  });

  it.each([
    ["non-HTML report", "application/json", 200, true],
    ["unsuccessful report", "text/html", 403, true],
    ["wrong image MIME type", "image/gif", 200, false],
  ])("falls back to text for a %s", async (_case, type, status, reportFailure) => {
    mockReport(r2PhotoA);
    const response = new Response("unexpected content", { status, headers: { "content-type": type } });
    const fetch = vi.fn();
    if (!reportFailure) fetch.mockResolvedValueOnce(html());
    fetch.mockResolvedValueOnce(response);
    vi.stubGlobal("fetch", fetch);
    expect(await patrolLinkPreview(text, host)).toBeNull();
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(reportFailure ? [report] : [report, r2PhotoA]);
    expect(patrolThumbnails).not.toHaveBeenCalled();
  });

  it.each([[true, 128 * 1024], [false, 2 * 1024 * 1024]])("rejects a streamed response beyond its limit (HTML: %s)", async (reportTooLarge, limit) => {
    mockReport(r2PhotoA);
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(limit));
        controller.enqueue(new Uint8Array(1));
      },
    });
    const oversized = new Response(body, { headers: { "content-type": reportTooLarge ? "text/html" : "image/jpeg" } });
    const fetch = vi.fn();
    if (!reportTooLarge) fetch.mockResolvedValueOnce(html());
    fetch.mockResolvedValueOnce(oversized);
    vi.stubGlobal("fetch", fetch);
    expect(await patrolLinkPreview(text, host)).toBeNull();
    expect(patrolThumbnails).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(reportTooLarge ? 1 : 2);
  });

  it("falls back to text when the deadline expires while fetching a photo", async () => {
    mockReport(r2PhotoA);
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    const fetch = vi.fn().mockResolvedValueOnce(html())
      .mockImplementationOnce(() => { deadline.abort(); return new Promise(() => {}); });
    vi.stubGlobal("fetch", fetch);
    const linkPreview = await patrolLinkPreview(text, host);
    expect(timeout).toHaveBeenCalledWith(4000);
    expect(linkPreview).toBeNull();
    const message = await generateWAMessageContent({ text, linkPreview }, { upload: vi.fn() });
    expect(message.extendedTextMessage).toMatchObject({ text });
    expect(message.extendedTextMessage?.jpegThumbnail).toBeUndefined();
  });

  it("falls back to text when the source cannot be decoded safely", async () => {
    mockReport(r2PhotoA);
    const { patrolThumbnails: realThumbnails } = await vi.importActual<{ patrolThumbnails: typeof patrolThumbnails }>(
      "../session/patrol-thumbnail",
    );
    vi.mocked(patrolThumbnails).mockImplementationOnce(realThumbnails);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(html()).mockResolvedValueOnce(image()));
    expect(await patrolLinkPreview(text, host)).toBeNull();
  });

  it("keeps the compact card when the large JPEG exceeds its limit", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(html())
      .mockResolvedValueOnce(new Response(jpeg, { headers: { "content-type": "image/jpeg" } })));
    vi.mocked(patrolThumbnails).mockReturnValue({ small: Buffer.from(jpeg), large: null });
    const upload = vi.fn();
    const preview = await patrolLinkPreview(text, host, upload);
    expect(preview?.jpegThumbnail).toEqual(Buffer.from(jpeg));
    expect(preview?.highQualityThumbnail).toBeUndefined();
    expect(upload).not.toHaveBeenCalled();
  });
});
