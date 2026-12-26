import { Fragment } from 'react';
import { Hint } from '../../ui/Hint';
import { plainText } from '../review/plainText';
import { lengthNote, type CardLine } from './appLine';

export function CardFacts({ line }: { readonly line: CardLine }) {
  return <>
    {line.facts.length > 0 && <dl className="inbox-card-context" data-testid="inbox-app-facts">
      {line.facts.map((fact, index) => <Fragment key={index}><dt>{plainText(fact.label)}</dt><dd data-attention={fact.label === 'Attention' || undefined}>{plainText(fact.value)}</dd></Fragment>)}
    </dl>}
    {line.quotes.map((quote, index) => <section key={index} className="inbox-quote" data-testid="inbox-quote">
      <h3 className="inbox-label">{plainText(quote.label)}</h3>
      <pre className="inbox-raw inbox-quote-text" tabIndex={0} aria-label={plainText(quote.label)}>{plainText(quote.text, { multiline: true })}</pre>
      <Hint>{lengthNote(quote.text)}</Hint>
    </section>)}
  </>;
}
