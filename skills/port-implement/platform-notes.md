# Matching RN on each platform

What made port agents miss by a few points, or fail an accessibility test they couldn't see the
cause of, and what fixed it. Read the section for the failure you have.

## Text height: a layout test is off by a few points

RN draws each line of a `Text` exactly `lineHeight` tall, the first and last lines too. Neither
platform does so by default.

**Compose.** By default Compose trims the space above the first line and below the last. Set
`lineHeightStyle = LineHeightStyle(LineHeightStyle.Alignment.Center, LineHeightStyle.Trim.None)` on
the style so each line keeps its full height.

When the font is taller than its `lineHeight` (a 36sp heading on 44sp lines, say), RN shrinks every
line to `lineHeight`, taking half the excess from the ascent and half from the descent. Only
`LineHeightStyle(Alignment.Center, Trim.Both, Mode.Tight)` does the same; `Trim.None` makes a
two-line heading 2 to 4 points too tall.

**SwiftUI.** `lineSpacing` can't shrink lines below the font's own height, and `Text` adds the
font's leading. RN's text is UIKit's text laid out with exact line heights: a `UILabel` (through
`UIViewRepresentable`, as a `DesignSystem` component: IOS-ARCH-011 keeps UIKit out of features) with an `NSParagraphStyle` whose `minimumLineHeight` and `maximumLineHeight`
are both `lineHeight` matches it, cutting what the font has over the line from its top.

SwiftUI also moves a word down to avoid leaving one alone on the last line, so a title can break
differently from RN's. A `UILabel` fills each line before starting the next, as RN does.

## Accessibility: a card or row should be one element

RN's iOS build makes a touchable with text inside one accessibility element, labelled with all its
text; a button inside it, such as a favorite heart, isn't exposed on its own.

**SwiftUI.** `.accessibilityElement(children: .ignore)` doesn't hide a `UIViewRepresentable`'s
`UILabel`: UIKit views stay in iOS's accessibility tree. Give the container an
`.accessibilityRepresentation { Button(action:) { Text(verbatim: label) } }` on iOS. The
representation shows nothing on macOS, so a package's tests that run on the Mac read
`.accessibilityElement(children: .ignore)` with `.accessibilityLabel(label)` instead: split the two
with `#if os(iOS)`.

**Compose.** `Modifier.semantics(mergeDescendants = true)` on the clickable container, with
`contentDescription` when RN's label differs from the text the children show.

## A flow can't find what the screen shows

Maestro matches `text:` case-insensitively and takes the first match. A tab labelled `Community` also
matches a `community` caption higher up the screen. That's for the flow's author to fix (`(?-i)` at the
start of the pattern), not the port: if a locked flow taps the wrong element, escalate
`protected-change` naming the two elements.
