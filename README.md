# ottertrail

The Node.js SDK for [Ottertrail](https://ottertrail.dev), web analytics and error tracking.

Version 0.1 has one function, `signUserId()`. It signs the ID of a signed-in user on your server, so that Ottertrail can trust that the ID came from you.

## Install

```sh
npm install ottertrail
```

It has no dependencies. It is ESM only and includes TypeScript types.

## Quick start

Ottertrail's tracker can attach a signed-in user's ID to events. Anyone with the project's public key can send any user ID. This SDK signs IDs on your server, so Ottertrail can check them.

1. In Ottertrail, open the project's settings. On the General tab, under Keys, press Show beside the secret key, and copy it.
2. Set `OTTERTRAIL_SECRET_KEY` in your server's environment. Replace `sk_...` with the key you copied, then start or restart your app. Keep the key out of browser code and out of source control:

   ```sh
   export OTTERTRAIL_SECRET_KEY=sk_...
   ```

3. On your server, sign the signed-in user's ID when you render their page or return their sign-in details:

   ```js
   import { signUserId } from "ottertrail";

   // Reads the key from OTTERTRAIL_SECRET_KEY.
   const signature = signUserId(user.id);
   ```

4. Update the tracker snippet from the General tab in your page template. Replace `USER_ID` with the signed-in user's ID, and `SIGNATURE` with the signature from step 3. Use your template's HTML escaping for the ID. Leave out both attributes for visitors who are not signed in:

   ```html
   <script
     defer
     src="https://your-instance.ottertrail.app/t.js"
     data-key="pk_..."
     data-user-id="USER_ID"
     data-user-signature="SIGNATURE"
   ></script>
   ```

   In a single-page app, return the user ID and its signature from your server. Once the tracker has loaded, call `window.ottertrail?.identify(userId, signature)` after sign-in, and when a page load restores a signed-in session. Call `window.ottertrail?.reset()` at sign-out.

5. Open your site and sign in. The user shows on the project's Users page.
6. Once your site sends a signature with every user ID, open General in the project's settings. Under Signed user IDs, turn on "Only accept signed user IDs". Events with a missing or wrong signature are still stored, without the user ID.
7. To check it, sign in as a user who has not used the site before. The user shows on the Users page only when the signature is correct.

## `signUserId(userId, secretKey?)`

Returns the signature of `userId` as 64 lower-case hex characters: the HMAC-SHA256 of the trimmed ID, keyed with the project's secret key.

- `userId`: a string, or a number that is a safe integer. It is trimmed first, as the tracker trims it.
- `secretKey`: the project's secret key, `sk_` followed by 64 lower-case hex characters, from the project's settings. If you leave it out, the function reads `OTTERTRAIL_SECRET_KEY`.

Put the signature in the page beside the ID: in `data-user-signature` on the tracker's script tag, or as the second argument of `ottertrail.identify(id, signature)`.

After your site sends signatures, turn on "Only accept signed user IDs" in the project's settings. Events with a missing or wrong signature are still stored, without the user ID.

### Example with Express

```js
import express from "express";
import { signUserId } from "ottertrail";

const app = express();

const escapeHtml = (text) =>
  text.replace(
    /[&<>"']/g,
    (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char],
  );

app.get("/", (req, res) => {
  // Your own sign-in sets req.user.
  const user = req.user;
  const identity = user
    ? ` data-user-id="${escapeHtml(String(user.id))}" data-user-signature="${signUserId(user.id)}"`
    : "";

  res.send(`<!doctype html>
<html>
  <head>
    <script defer src="https://your-instance.ottertrail.app/t.js" data-key="pk_..."${identity}></script>
  </head>
  <body>Hello</body>
</html>`);
});

app.listen(3000);
```

Run it with the key in the environment:

```sh
OTTERTRAIL_SECRET_KEY=sk_... node server.js
```

### Keep the secret key on the server

Anyone who has the secret key can send events with any user ID. Use it only in server code. Never put it in code that runs in a browser, in a page, or in a public repository. The public key (`pk_...`) is the one that goes in the page.

### Errors

`signUserId()` throws a `TypeError` when:

- the user ID is not a string or a safe integer,
- the trimmed ID is empty or longer than 200 characters,
- the ID has a control character (such as a line break) or an unpaired surrogate,
- there is no secret key, or it is not `sk_` followed by 64 lower-case hex characters.

The error message never contains the secret key.

## Node.js versions

Node.js 22 and later. Each version is tested on Node.js 22, 24, and 26.

## License

[MIT](LICENSE)
