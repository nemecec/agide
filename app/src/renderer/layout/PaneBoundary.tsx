import { Component, type ReactNode } from 'react';
import { api } from '../api';
import { Button } from '../ui/Button';

interface Props {
  readonly title: string;
  /** What the pane draws from: a failed pane is drawn again when it changes. A pane without a failure keeps its state. */
  readonly source: string;
  readonly children: ReactNode;
}
interface State {
  readonly failed: boolean;
}

/** A pane failure leaves the window and its document stores available. */
export class PaneBoundary extends Component<Props, State> {
  override state: State = { failed: false };
  static getDerivedStateFromError(): State { return { failed: true }; }
  override componentDidCatch(error: Error): void { console.error('Pane could not be drawn', error); }
  override componentDidUpdate(previous: Props, before: State): void {
    if (before.failed && this.state.failed && previous.source !== this.props.source) this.setState({ failed: false });
  }
  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    return <section role="alert" className="pane-recovery">
      <h2>{this.props.title}</h2>
      <p>This pane could not be drawn. Your draft is kept in this window.</p>
      <Button onClick={() => this.setState({ failed: false })}>Try again</Button>
      <Button onClick={() => void api().invoke('quickbar_open', {})}>Open another leaf</Button>
    </section>;
  }
}
