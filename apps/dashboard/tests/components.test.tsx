import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { ApiError, type Summary } from '../src/lib/api';
import { ApiProvider } from '../src/lib/auth';
import type { ApiClient } from '../src/lib/api';
import { KpiStrip } from '../src/components/KpiStrip';
import { TimeseriesChart } from '../src/components/TimeseriesChart';
import { LoginPage, loginErrorMessage } from '../src/pages/LoginPage';
import { installSnippet } from '../src/pages/SettingsPage';

const metrics = (n: number) => ({ visitors: n, newVisitors: 0, sessions: n, pageViews: n * 2, events: n * 3, avgSessionSeconds: 90, bounceRate: 0.4 });
const summary: Summary = {
  range: { from: 'a', to: 'b', tz: 'UTC' },
  previousRange: { from: 'c', to: 'a' },
  current: metrics(150),
  previous: { ...metrics(100), bounceRate: 0.5 },
};

describe('KpiStrip', () => {
  it('shows values with change versus the previous period and lets you choose the chart metric', async () => {
    const onMetric = vi.fn();
    render(<KpiStrip summary={summary} metric="visitors" onMetric={onMetric} />);
    expect(screen.getByRole('button', { name: /Visitors/ })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getAllByText('▲ 50%').length).toBeGreaterThan(0);
    expect(screen.getByText('1m 30s')).toBeInTheDocument();
    // bounce rate went from 50% to 40%: lower is better, so that is the "good" tone
    expect(screen.getByText('▼ 20%')).toHaveClass('delta-good');
    await userEvent.click(screen.getByRole('button', { name: /Sessions/ }));
    expect(onMetric).toHaveBeenCalledWith('sessions');
  });
});

describe('TimeseriesChart', () => {
  const points = [0, 1, 2].map((i) => ({ start: `2026-12-1${i}T00:00:00Z`, local: `2026-12-1${i}T00:00:00`, visitors: i * 5, sessions: i, pageViews: i, events: i }));
  it('has a text alternative and a table view with exact values', async () => {
    render(<TimeseriesChart points={points} metric="visitors" interval="day" />);
    expect(screen.getByRole('img', { name: /Visitors per day, 15 in total/ })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'View as table' }));
    expect(screen.getByRole('table')).toBeInTheDocument();
    expect(screen.getByText('Dec 12')).toBeInTheDocument();
    expect(screen.getByText('10')).toBeInTheDocument();
  });
  it('says so when there is no data', () => {
    render(<TimeseriesChart points={[]} metric="visitors" interval="day" />);
    expect(screen.getByText(/No data in this range/)).toBeInTheDocument();
  });
});

describe('LoginPage', () => {
  const fakeClient = (login: ApiClient['login']) =>
    ({ state: { status: 'signedOut', user: null }, subscribe: () => () => undefined, restore: async () => undefined, login }) as unknown as ApiClient;

  it('signs in and clears the password on failure with a plain message', async () => {
    const login = vi.fn().mockRejectedValue(new ApiError(401, 'INVALID_CREDENTIALS', 'x'));
    render(
      <ApiProvider client={fakeClient(login)}>
        <MemoryRouter><LoginPage /></MemoryRouter>
      </ApiProvider>,
    );
    await userEvent.type(screen.getByLabelText('Email'), 'a@example.com');
    await userEvent.type(screen.getByLabelText('Password'), 'wrong-password');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(login).toHaveBeenCalledWith('a@example.com', 'wrong-password');
    expect(await screen.findByRole('alert')).toHaveTextContent('Email or password is incorrect.');
    expect(screen.getByLabelText('Password')).toHaveValue('');
  });

  it('maps errors to friendly text', () => {
    expect(loginErrorMessage(new ApiError(0, 'NETWORK', 'x'))).toMatch(/Cannot reach/);
    expect(loginErrorMessage(new ApiError(429, 'RATE_LIMITED', 'x'))).toMatch(/Too many/);
    expect(loginErrorMessage(new Error('boom'))).toBe('Could not sign in. Try again.');
  });
});

describe('install snippet', () => {
  it('uses the attributes the SDK reads', () => {
    const s = installSnippet('ua_abcd1234_secret', 'https://api.example.com');
    expect(s).toContain('data-api-key="ua_abcd1234_secret"');
    expect(s).toContain('data-endpoint="https://api.example.com"');
  });
});
