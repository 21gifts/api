# Fiat amounts

This rule is binding for every stored amount, every response, and every review.
It wins over any sentence in this repository that writes a daily close, a later
spot, or a round trip through sats onto a committed amount.

The supported currencies are USD, CHF, EUR, and PHP. The rule is the same for
each of them. No currency is special.

## A committed amount keeps the figures fixed when it was created

A payment, charge, gift, loan, ask, repayment, or any other amount that already
exists keeps the fiat figures fixed at that moment. A later read returns those
figures. It does not compute new ones.

If a person types an amount in one currency, the stored string is that decimal
with a comma written as a dot and with spaces around it removed. Typing 5.00
stores 5.00. Typing 12,00 stores 12.00. It is never derived again from the
sats. Converting those sats back through any rate,
including the rate used at that moment and including a stored daily close, can
round 5.00 to 4.99. That rounding is forbidden for the currency that was typed.

The other supported currencies are the amounts frozen at that same moment.
Later reads return those frozen strings. They do not recompute them.

A missing frozen string stays missing. It is JSON `null`. It is not filled from
the current spot, and it is not filled later from a daily close, a migration,
or another row. The amount remains without that currency.

## A till charge returns the typed figure to the shop and to the payer

The shop operator types the till amount. When that amount is typed in one
currency, the stored string is that decimal with a comma written as a dot and
with spaces around it removed. The shop's till read and the payer's read of
that same charge both return that string. The payer pays in bitcoin. That payment does not
change the string.

Typing 12.00 pesos stores 12.00. Both sides receive 12.00 and both show
12.00. Neither side receives or shows 12.01 or 11.99. The same holds when
the typed currency is the dollar, the franc, or the euro. No currency is
special.

Neither side derives that string from the sats, from the rate that turned the
typed digits into sats, from a later spot, or from a daily close. The payer's
own display currency does not replace it. The string stays on the open
charge, on the paid charge, and on the history both sides keep of that
payment. A response that carries only the sat count, so either side prices
those sats, breaks this rule.

## A gift to a fiat credit that is still collecting

A fiat credit counts each gift toward its typed goal by the gift's amount in
the credit currency, and repays each giver that amount. So a gift is stored on
such a credit only with an amount in that currency that the server fixed:
the payer's shown amount after the server checked it against the stored spot,
or the gift's sats priced by the server at that stored spot, rounded down to a
cent. This holds for every path a gift takes, the invoice and the settlement
of a zap alike.

A gift that reaches the credit already paid but without such an amount is
priced only at a stored spot taken near its payment: the quote's time must lie
less than ten minutes before or after the time the payment was made (the
receipt's time). A spot from later, such as the one of a pass that finds the
receipt hours afterwards, does not price it. When an operator settles a gift by
hand, the payment was made some time before and its time is not known, so no
spot prices it: such a gift is not stored while the credit collects. This
holds as well when the settle by hand only completes a gift whose sats an
older release already stored without the record of its amount: that record is
the giver's amount, so it is written only with an amount the server checked,
and otherwise not at all while the credit collects. It is not written without
an amount either, since a giver without an amount would share the credit with
all other givers by sats.

A gift that has no such amount when it would be stored is not stored while
the credit collects. It is not stored with a missing amount and filled in
later. A committed amount without the credit currency stays as it is; it is
not filled from a spot. A committed amount the server never checked, such as a
forum invoice pinned before the spot check existed, is not such an amount
either: the payer chose it. Such a gift is not stored while the credit
collects, and its amount is not priced again. Each invoice records whether
the server checked its amount when it was minted
(`message_invoice.fiat_spot_checked`); an invoice without that record counts
as unchecked. The check and that record reach production in the same
release, and older invoices get no record afterwards, so every invoice minted
before that release counts as unchecked, even where a test environment had
already checked it. A gift that is no giver of the credit, such as a Fond
payout, adds its sats but no amount in any currency to the credit.

## What may use the rate of now

The current spot, served for what a holding is worth right now, is not a
committed amount.

While a person is still typing, the current spot may turn those digits into
sats for the payment that is about to be created. The figure stored for the
currency they typed is the figure they typed, not the sats converted back.

## Daily rates

`btc_usd_daily` and `usd_fiat_daily` are the market's daily closes. They are
not the amount of a payment. A payment does not read them to replace, fill, or
correct its own fiat figures.
