# Agent Note: An image-only send runs the ordinary submit attempt

Status: implemented

## Problem

The Web input machine refused Enter on a blank draft and did not know that images were attached. `SessionInputShell.submit()` therefore sent an image-only draft on its own path: it called the default sink directly, kept the phase `plain`, and guarded only against a second image-only send with a boolean. Until the Host accepted the image, two things went wrong ([issue #307](https://github.com/centurionarx/arx-harness/issues/307)):

- Enter on newly typed text started an ordinary attempt that captured the same image, so the image was sent twice, and nothing ordered the two requests.
- Text that was only typed disappeared, because acceptance dispatched `send-committed`, which cleared the whole draft.

The path also passed an abort signal that nothing aborted, so closing the session did not cancel the send.

## Decision

- The `enter` event carries `images`, and the machine starts an attempt for a blank draft when it is true. An image-only send is now the ordinary `default-sink` attempt with an empty text.
- The existing `submitting` rules apply: the composer is read-only, a further Enter and image changes are refused, acceptance removes only the captured images and the enter-time draft, a failure keeps both, and disposal aborts the attempt.
- The bar's image removal asks the shell first and releases the browser file only when the shell dropped the image. It released the file before asking, so a removal refused during a send left an image that no retry could send.
- The separate path, its in-flight boolean, `commitSend`, and the `send-committed` event are deleted.

## Alternatives considered

**Keep the separate path and check its boolean in every submit.** That blocks the duplicate, but the phase would still read `plain`, so the composer would accept typing and image changes that the commit then has to separate from the sent content. The attempt already owns those rules.

**Let the user keep typing while the image is sent.** That would make an image-only send differ from a text send, which is read-only until the Host answers. Changing both is a separate product decision.

## Consequences

- The composer is read-only between an image-only Enter and the Host's answer, as it already was for text.
- The Host's own ordering of concurrently received prompts is unchanged; the composer no longer produces them from one session draft.
- `apps/web/tests/image-only-send.e2e.ts` holds the real prompt request in Chromium and pins the in-flight composer, the settled conversation, and the retained image after a failed attempt.
