import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import App from 'App';

describe('one-vs-one mode', () => {
  it('renders the attacker and defender panels inside the shared shell', () => {
    const markup = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/one-vs-one']}>
        <App />
      </MemoryRouter>,
    );

    expect(markup).toContain('Generation');
    expect(markup).toContain('Preset library');
    expect(markup).toContain('Weather');
    expect(markup).toContain('Terrain');
    expect(markup).toContain('Battle Context');
    expect(markup).toContain('Manage party and imported Pokemon');
    expect(markup).toContain('Attacker panel');
    expect(markup).toContain('Defender panel');
    expect(markup).toContain('Plan battle');
    expect(markup).toContain('Add a move to see the calculator breakdown.');
  });
});
