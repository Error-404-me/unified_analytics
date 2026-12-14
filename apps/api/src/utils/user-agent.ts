export type DeviceType = 'desktop' | 'mobile' | 'tablet';

export interface ParsedUserAgent {
  deviceType: DeviceType | null;
  os: string | null;
  osVersion: string | null;
  browser: string | null;
  /** Major version only (e.g. "126"): precise versions add fingerprinting risk, not insight. */
  browserVersion: string | null;
}

const WINDOWS_VERSIONS: Record<string, string> = {
  '10.0': '10', // Windows 11 also reports NT 10.0; browsers do not reveal the difference
  '6.3': '8.1',
  '6.2': '8',
  '6.1': '7',
};

// Order matters: Edge, Opera and Samsung Internet all also contain "Chrome/".
const BROWSERS: ReadonlyArray<readonly [string, RegExp]> = [
  ['Edge', /\bEdg(?:e|A|iOS)?\/(\d+)/],
  ['Opera', /\bOPR\/(\d+)/],
  ['Samsung Internet', /\bSamsungBrowser\/(\d+)/],
  ['Firefox', /\b(?:Firefox|FxiOS)\/(\d+)/],
  ['Chrome', /\b(?:Chrome|CriOS)\/(\d+)/],
  ['Safari', /\bVersion\/(\d+)[\d.]*.*\bSafari\//],
];

/**
 * A small, dependency-free User-Agent reader for the common browsers. It is
 * intentionally modest: unknown agents yield nulls rather than guesses.
 * Only a coarse summary is kept; the raw User-Agent string is never stored.
 */
export function parseUserAgent(raw: string | null | undefined): ParsedUserAgent {
  const result: ParsedUserAgent = {
    deviceType: null,
    os: null,
    osVersion: null,
    browser: null,
    browserVersion: null,
  };
  if (!raw) return result;
  const ua = raw.slice(0, 512);

  for (const [name, pattern] of BROWSERS) {
    const match = pattern.exec(ua);
    if (match) {
      result.browser = name;
      result.browserVersion = match[1] ?? null;
      break;
    }
  }

  let match: RegExpExecArray | null;
  if ((match = /\b(?:iPhone|iPad|iPod)\b.*?\bOS (\d+)/.exec(ua))) {
    result.os = 'iOS';
    result.osVersion = match[1] ?? null;
  } else if ((match = /\bAndroid(?: (\d+))?/.exec(ua))) {
    result.os = 'Android';
    result.osVersion = match[1] ?? null;
  } else if ((match = /\bWindows NT (\d+\.\d+)/.exec(ua))) {
    result.os = 'Windows';
    result.osVersion = WINDOWS_VERSIONS[match[1] ?? ''] ?? null;
  } else if (/\bCrOS\b/.test(ua)) {
    result.os = 'ChromeOS';
  } else if (/\bMac OS X\b/.test(ua)) {
    result.os = 'macOS'; // browsers freeze the reported macOS version, so it is not recorded
  } else if (/\bLinux\b|\bX11\b/.test(ua)) {
    result.os = 'Linux';
  }

  if (result.os || result.browser) {
    if (/\biPad\b|\bTablet\b|\bPlayBook\b|\bSilk\b/.test(ua) || (result.os === 'Android' && !/\bMobile\b/.test(ua))) {
      result.deviceType = 'tablet';
    } else if (/\bMobi|\biPhone\b|\biPod\b/.test(ua) || result.os === 'Android') {
      result.deviceType = 'mobile';
    } else {
      result.deviceType = 'desktop';
    }
  }
  return result;
}
