import { Component, type ReactNode } from 'react';

/** A canvas drawing error must not crash the whole editor (otherwise the canvas just vanishes without a message). */
export class CanvasBoundary extends Component<{ children: ReactNode; resetKey: unknown }, { error: Error | null; key: unknown }> {
  override state = { error: null as Error | null, key: this.props.resetKey };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  static getDerivedStateFromProps(props: { resetKey: unknown }, state: { error: Error | null; key: unknown }) {
    // page or element change = new render attempt
    return props.resetKey !== state.key ? { error: null, key: props.resetKey } : null;
  }

  override componentDidCatch(error: Error) {
    console.error('Editor canvas:', error);
  }

  override render() {
    if (this.state.error) {
      return (
        <div className="ed-canvas-error card pad stack-sm">
          <strong>Could not draw the canvas.</strong>
          <p className="small muted">{this.state.error.message}</p>
          <button type="button" className="btn small" onClick={() => this.setState({ error: null })}>
            Try again
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}
