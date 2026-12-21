# Making sites easy to test automatically

English | [日本語](site-testing.ja.md)

How to test a site you build, or one whose operator allows it, with wiz-browser without the run stopping halfway.

## Automated browsers carry a mark

In the Chrome that wiz-browser opens, `navigator.webdriver` is `true` for the page's JavaScript. This is the standard mark for "this browser is under automation" (W3C WebDriver specification). In the Chrome people use every day it is `false`.

Sites, and the outside services they embed, may behave differently when they see this mark. For example, Google account sign-in refuses browsers that carry it.

There are two ways to handle the mark. Choose by what you want.

| Goal | Method | Site change |
| --- | --- | --- |
| Turn off only the features that get in the way of automated tests | [Read the mark in the site and turn features off](#read-the-mark-in-the-site-and-turn-features-off) | Needed |
| Leave the site as it is and run under the same conditions as a person | [Remove the mark from the browser](#remove-the-mark-from-the-browser) | Not needed |

You cannot use both at once. With the mark removed, the site's check sees a person and keeps the features on.

## Read the mark in the site and turn features off

Check `navigator.webdriver` in the site's code and turn certain features off only during automated tests.

```js
const automated = navigator.webdriver === true;

if (!automated) {
  loadChatWidget();
  loadAnalytics();
}
```

### When to use it

| Feature | What happens in automated tests | What to do during automated tests |
| --- | --- | --- |
| Chat windows, surveys, newsletter pop-ups | They cover the button to press and the run stops | Do not show them |
| Analytics and ad tags | Test visits mix into production numbers | Do not load them |
| A/B tests | The page changes between runs, so results cannot be compared | Show a fixed variant |
| Auto-advancing carousels, long animations | The page never settles and targets move | Stop them |
| CAPTCHA, fraud detection | A person is asked to act and the run stops | In test environments only, switch to test keys |

### Cautions

- Browser settings can fake `navigator.webdriver`. Do not use it for security decisions. Keep checks that turn off CAPTCHA or fraud detection in test environments, never in production.
- This method does not test the features it turns off. Check them separately, by hand or with the next method, removing the mark from the browser.

## Remove the mark from the browser

To test with the same behavior a person gets, without changing the site, start Chrome with `--disable-blink-features=AutomationControlled`. `navigator.webdriver` becomes `false`, and the site behaves as it does in everyday Chrome.

### When to use it

- You cannot change the site's code, or you want to confirm production behavior without changing it
- An outside sign-in, such as a Google account, refuses automated browsers
- You want automated tests to cover features that the site's check turns off

### Define the browser

Add a definition to `~/.wiz-browser/browsers.json` (or to the project's `.wiz-browser/browsers.json` for that project only).

```json
{
  "browsers": {
    "chrome-manual": {
      "type": "local",
      "ref": "chrome",
      "args": ["--disable-blink-features=AutomationControlled"]
    }
  }
}
```

`ref: "chrome"` starts from the built-in Chrome settings and adds the arguments in `args`. The name (`chrome-manual` here) is up to you. After adding it, check that it starts.

```bash
npx -y wiz-browser@latest doctor --browser chrome-manual
```

### Use it

Tell the agent which browser to use by name.

```text
With chrome-manual, try the sign-up on the staging site through to the end
```

Creating a profile that stays signed in works the same way. Sign in in the window and save it, and later runs start signed in.

```text
With chrome-manual, open a sign-in window to create the saved profile work
```

> Pages you view while signed in, and their screenshots when Vision is used, are sent to Jev (TypeSafe API).

To check that the mark is gone, open DevTools in a `headed: true` window and see that `navigator.webdriver` is `false` in the console.

### Cautions

- This argument changes only the `navigator.webdriver` mark. Services that tell automation apart by other signs, such as the speed or pattern of actions, may still refuse.
- Use it on your own sites or on sites whose operator allows it. Do not use it to get around other people's bot protection.

## Related

- [Browsers](../reference/browsers.md): writing `browsers.json` and `ref`
- [Choose how to sign in](usage.md#choose-how-to-sign-in): `profile` and `auth`
