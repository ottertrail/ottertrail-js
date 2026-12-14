# ottertrail

The Node.js SDK for [Ottertrail](https://ottertrail.dev), web analytics and error tracking.

It has four parts:

- `signUserId()` signs the ID of a signed-in user on your server, so that Ottertrail can trust that the ID came from you.
- `track()` sends events of signed-in users from your server, such as a payment or a cancelled subscription.
- `npx ottertrail sourcemaps upload` uploads your website's source maps, so error pages show stack traces in your original code.
- `Ottertrail` is a client of your instance's API. It reads reports, and creates and changes data, with your API key.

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
6. Once your site sends a signature with every user ID, open General in the project's settings. Under Signed user IDs, turn on "Require signed user IDs". Events with a missing or wrong signature are still stored, without the user ID.
7. To check it, sign in as a user who has not used the site before. The user shows on the Users page only when the signature is correct.

## `signUserId(userId, secretKey?)`

Returns the signature of `userId` as 64 lower-case hex characters: the HMAC-SHA256 of the trimmed ID, keyed with the project's secret key.

- `userId`: a string, or a number that is a safe integer. It is trimmed first, as the tracker trims it.
- `secretKey`: the project's secret key, `sk_` followed by 64 lower-case hex characters, from the project's settings. If you leave it out, the function reads `OTTERTRAIL_SECRET_KEY`.

Put the signature in the page beside the ID: in `data-user-signature` on the tracker's script tag, or as the second argument of `ottertrail.identify(id, signature)`.

After your site sends signatures, turn on "Require signed user IDs" in the project's settings. Events with a missing or wrong signature are still stored, without the user ID.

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

## Send events from your server

Some events happen only on your server, such as a payment, a renewal, or a cancelled subscription. Others must not be faked by a page. Send them with `track()`:

```js
import { track } from "ottertrail";

// Reads OTTERTRAIL_HOST and OTTERTRAIL_SECRET_KEY.
const result = await track({
  name: "subscription_started",
  userId: user.id,
  properties: { plan: "team", seats: 5 },
});
// { stored: 1, tooOld: 0, ignored: 0 }
```

Set these variables in your server's environment:

- `OTTERTRAIL_HOST`: the address where your instance's dashboard opens, such as `https://name.ottertrail.app`.
- `OTTERTRAIL_SECRET_KEY`: the project's secret key, from the project's settings. Keep it on the server.

The events show in Users, on each user's page, in Retention, and in Custom events. They do not show in Web analytics, Funnels, or Experiments, because they have no visitor or visit.

### `track(events, options?)`

Sends one event, or a list of 1 to 50, in one request. It returns a promise of the instance's counts:

- `stored`: the events that the instance stored. Events that it already had from an earlier try count here too.
- `tooOld`: the events that happened more than 24 hours ago. They are not stored.
- `ignored`: the events that the instance's plan does not store, for example above its monthly limit.

Each event has:

| Field        | Required | What it is                                                                                                                                                                                          |
| ------------ | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`       | Yes      | 1 to 200 characters, without control characters. The tracker's own names are refused: `pageview`, `engagement`, `experiment`, `error`, `outbound_link`, `file_download`, `not_found`, and `vitals`. |
| `userId`     | Yes      | The user's ID: a string, or a safe integer. It is trimmed, as `signUserId()` trims it, and must then be 1 to 200 characters on one line. It needs no signature.                                     |
| `properties` | No       | At most 30 properties. Each name is 1 to 100 characters. Each value is a string of at most 500 characters, a number, a boolean, or `null`. At most 8 KB as JSON.                                    |
| `path`       | No       | The page that the event belongs to, such as `/checkout`. It starts with one `/` and has at most 2,048 characters. The instance drops a query or a fragment.                                         |
| `occurredAt` | No       | When it happened: a `Date`, or milliseconds since 1970. Default: now. The instance refuses a time more than 5 minutes ahead of its clock.                                                           |
| `id`         | No       | A UUID. Default: a new random one. The instance stores an event once for each ID, so a retry does not count it twice.                                                                               |

The options are:

| Option        | What it is                                                                                                              |
| ------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `host`        | The instance's address. Default: `OTTERTRAIL_HOST`. It must use `https://`. `http://` is allowed only for `localhost`.  |
| `secretKey`   | The project's secret key. Default: `OTTERTRAIL_SECRET_KEY`.                                                             |
| `environment` | Such as `staging`. 1 to 64 letters, digits, `.`, `_`, or `-`, starting with a letter or a digit. Default: `production`. |
| `release`     | Such as `api@2.3.0`. 1 to 200 characters, without spaces or control characters.                                         |
| `timeout`     | How long to wait for each try, in milliseconds. Default: 10,000.                                                        |

### Retries

When the instance cannot be reached, or answers 429 (too many events) or 503 (busy), `track()` sends the same request again, up to 2 more times. It waits as long as the instance's `Retry-After` header says, up to 30 seconds. Without the header, it waits 1 second, then 2 seconds. The events keep their IDs, so the instance stores each one only once.

If you send an event again yourself, for example from a job queue, give it the same `id` as the first time.

### Errors

`track()` checks every event and option before it sends anything. When one is not valid, the promise rejects with a `TypeError`, and nothing is sent.

When the instance refuses the events, or cannot be reached after 3 tries, the promise rejects with an `OttertrailError`. It has:

- `status`: the HTTP status, such as `401`. It is `undefined` when the instance did not answer.
- `code`: the instance's error code, such as `unknown_key`.
- `serverMessage`: the instance's message.

```js
import { OttertrailError, track } from "ottertrail";

try {
  await track({ name: "invoice_paid", userId: user.id });
} catch (error) {
  if (error instanceof OttertrailError) console.error(error.status, error.code, error.message);
  else throw error;
}
```

The codes are:

| Status | Code          | When                                                                      |
| ------ | ------------- | ------------------------------------------------------------------------- |
| 400    | `bad_event`   | An event is not valid, for example its time is more than 5 minutes ahead. |
| 401    | `unknown_key` | No project has this secret key.                                           |
| 403    | `refused`     | The instance cannot save events.                                          |
| 429    | `too_many`    | Too many events, after the retries.                                       |
| 503    | `unavailable` | The instance is busy, after the retries.                                  |

No error message contains the secret key. `track()` does not follow redirects, so the key goes only to the address that you gave.

## Source maps

A source map links your minified JavaScript to your original code. Upload your maps so error pages show stack traces with the original file names and line numbers.

### 1. Build hidden source maps

Make your build write source maps, but without the `//# sourceMappingURL` comment in the files. With Vite:

```js
// vite.config.js
export default {
  build: { sourcemap: "hidden" },
};
```

The command finds every `*.js.map`, `*.mjs.map`, and `*.cjs.map` file in the build folder, each next to its minified file (`assets/app.js.map` next to `assets/app.js`). A map without its file is skipped with a warning. Symlinks are not followed.

### 2. Upload them in CI, after the build

```sh
npx ottertrail sourcemaps upload dist
```

with these environment variables:

- `OTTERTRAIL_SECRET_KEY`: the project's secret key, from the project's settings. Keep it in your CI's secrets. The command reads it only from this variable, never from an option, because command lines end up in shell history and CI logs. It never prints the key.
- `OTTERTRAIL_HOST`: the address where your instance's dashboard opens, such as `https://name.ottertrail.app`, or your own domain. You can pass `--host` instead.

For example, in GitHub Actions:

```yaml
- run: npm run build
- run: npx ottertrail sourcemaps upload dist
  env:
    OTTERTRAIL_SECRET_KEY: ${{ secrets.OTTERTRAIL_SECRET_KEY }}
    OTTERTRAIL_HOST: https://name.ottertrail.app
```

Upload before you deploy the build: by default, the command deletes each `.map` file after its upload, so that your maps are not published with your site. A map that failed to upload stays. Pass `--keep` to keep them all.

### The release

Ottertrail uses a map only for errors of the same release. The release is the tracker's `data-release`, so both must have the same value.

By default, the command uses the current git commit (`git rev-parse HEAD`). Put the same commit in the tracker's script tag:

```html
<script
  defer
  src="https://name.ottertrail.app/t.js"
  data-key="pk_..."
  data-release="9f2c1e7d0b6a4c3e8f1a2b3c4d5e6f708192a3b4"
></script>
```

Or choose the release yourself with `--release`, such as `--release 1.4.2`, and use the same value in `data-release`. A release is 1 to 200 characters, with no spaces or control characters. Without git or `--release`, the command stops.

### URL paths

Each map is uploaded for the URL path of its minified file, as the browser reports it in a stack. The path is the file's path in the build folder, after `--url-prefix`. Use `--url-prefix` when the folder is not served from the root of your site. A full URL, such as that of a CDN, counts by its path only.

| File in the build folder | `--url-prefix`                     | URL path                   |
| ------------------------ | ---------------------------------- | -------------------------- |
| `assets/app.js`          | (none, so `/`)                     | `/assets/app.js`           |
| `assets/app.js`          | `/static/`                         | `/static/assets/app.js`    |
| `app.js`                 | `https://cdn.example.com/my-site/` | `/my-site/app.js`          |
| `my files/café.js`       | `/`                                | `/my%20files/caf%C3%A9.js` |

Run with `--dry-run` to see the path of each map. It sends and deletes nothing, and needs no key.

### Space

Maps take space in your instance: 250 MB on Hobby, and 2 GB on Pro, for all its projects together. When a new map does not fit, the instance deletes the maps of the oldest releases first, and the command prints each release that it deleted. Use the Source maps tab in the project's settings to view the remaining maps or delete a release's maps.

### Options

```text
npx ottertrail sourcemaps upload [dir] [options]
```

| Option                | What it does                                               |
| --------------------- | ---------------------------------------------------------- |
| `[dir]`               | The build folder. Default: `dist`.                         |
| `--release <release>` | The release. Default: the git commit.                      |
| `--host <url>`        | The instance's address. Default: `OTTERTRAIL_HOST`.        |
| `--url-prefix <path>` | The URL path that the folder is served from. Default: `/`. |
| `--concurrency <n>`   | Uploads at the same time, 1 to 8. Default: 2.              |
| `--dry-run`           | List each map and its URL path. Send and delete nothing.   |
| `--keep`              | Keep the `.map` files after their upload.                  |
| `--help`              | Show the help.                                             |

When the instance is busy, the command waits and tries again, up to 4 times for each map. When the key is wrong, the instance is over its disk limit, or a map does not fit in the plan's space, it stops: the other maps would fail the same way.

### Exit codes

| Code | When                                                                       |
| ---- | -------------------------------------------------------------------------- |
| 0    | The command succeeded, including `--dry-run` and `--help`.                 |
| 1    | A map failed to upload or to be deleted, or the folder has no source maps. |
| 2    | The command line, the key, the address, or the release is wrong.           |

## The API

The `Ottertrail` class is a client of your instance's API at `/api/v1`. It reads reports and lists. With a key that has **Read and write**, it also creates and changes projects, goals, monitors, and other data. It has one method for each operation of the [API reference](https://ottertrail.dev/docs/api).

### Create a key

1. In the dashboard, open the account's menu at the bottom of the rail, then **API keys**.
2. Press **Create key**. Choose **Read only**, or **Read and write** to create and change data.
3. Copy the key. Ottertrail shows it only once.
4. Set these variables in your server's environment:
   - `OTTERTRAIL_API_KEY`: the key, `otk_` followed by 64 lower-case hex characters.
   - `OTTERTRAIL_HOST`: the address where your instance's dashboard opens, such as `https://name.ottertrail.app`. If your instance uses a domain of your own, use that domain.

The key reads the data of every project that you can open. Keep it on the server, and out of source control.

### Example

List the projects, then read Web analytics of one project for the last 30 days:

```js
import { Ottertrail } from "ottertrail";

// Reads OTTERTRAIL_HOST and OTTERTRAIL_API_KEY.
const ottertrail = new Ottertrail();

const { projects } = await ottertrail.listProjects();
for (const project of projects) console.log(project.id, project.name);

const report = await ottertrail.webAnalytics(projects[0].id, {
  period: "30d",
  country: ["MY", "SG"],
});
```

### `new Ottertrail(options?)`

| Option    | What it is                                                                                                             |
| --------- | ---------------------------------------------------------------------------------------------------------------------- |
| `host`    | The instance's address. Default: `OTTERTRAIL_HOST`. It must use `https://`. `http://` is allowed only for `localhost`. |
| `apiKey`  | Your API key. Default: `OTTERTRAIL_API_KEY`.                                                                           |
| `timeout` | How long to wait for each try, in milliseconds. Default: 10,000.                                                       |

The constructor checks the address, the key's form, and the timeout. When one is not valid, it throws a `TypeError`. The client sends the key only in the `Authorization` header. The key is not in an error message, and `console.log` of the client does not show it.

### Methods

Each method has the name of its operation in camelCase. For example, `list_projects` is `listProjects()`, and `web_analytics` is `webAnalytics()`. Each method's doc comment has the operation's summary and a link to its page.

The path parameters come first, in the path's order. The query or the body comes last, as one object:

```js
await ottertrail.error(projectId, fingerprint, { period: "7d" });
await ottertrail.renameProject(projectId, { name: "Shop" });
```

A filter takes one value or a list. The client sends a list as a repeated parameter, as `country=MY&country=SG`. It leaves out a parameter whose value is `undefined`.

Each method returns a promise of the answer's JSON object. A later version of the API can add fields to an answer. The client returns them too, and does not fail on them. In TypeScript, an answer has the type `JsonObject`. Check a field's type before you use it.

### Retries

The client sends a request up to 3 times. It sends a GET, PUT, or PATCH request again after a network failure, a timeout, or the statuses 429, 502, 503, and 504. It sends a POST request again only after 429, because the instance refused it before any change.

The client waits as long as the `Retry-After` header says, up to 30 seconds. Without the header, it waits 1 second, then 2 seconds.

### Errors

When the instance refuses a request, the promise rejects with an `OttertrailError`. It has:

- `status`: the HTTP status, such as `403`.
- `code`: the answer's `error`, such as `read_only`.
- `serverMessage`: the answer's `message`, which says what to correct.

When the client cannot reach the instance after 3 tries, the promise rejects with an `OttertrailNetworkError`. A timeout of the last try gives this error too. It is also an `OttertrailError`, with `status` and `code` undefined. Its `timedOut` is `true` when the last try timed out.

```js
import { Ottertrail, OttertrailError, OttertrailNetworkError } from "ottertrail";

try {
  await ottertrail.listProjects();
} catch (error) {
  if (error instanceof OttertrailNetworkError) console.error("Unreachable", error.timedOut);
  else if (error instanceof OttertrailError) console.error(error.status, error.code, error.message);
  else throw error;
}
```

Some of the codes are:

| Status | Code                | When                                                                    |
| ------ | ------------------- | ----------------------------------------------------------------------- |
| 400    | `bad_request`       | A parameter has a wrong value, or the route does not take it.           |
| 401    | `invalid_key`       | The key is unknown, ended, or revoked, or its person left the instance. |
| 403    | `read_only`         | The key has **Read only**, and the route needs **Read and write**.      |
| 403    | `not_for_keys`      | The body has a field that the route does not take from API keys.        |
| 403    | `locked`            | The dashboard is locked.                                                |
| 404    | `no_such_project`   | The project does not exist, or the key cannot read it.                  |
| 429    | `too_many_requests` | Too many requests, after the retries.                                   |
| 503    | `unavailable`       | The database does not answer, after the retries.                        |

[API keys](https://ottertrail.dev/docs/instance/api-keys) lists every code.

The client does not follow redirects, so the key goes only to the address that you gave. An instance on a domain of your own answers its `ottertrail.app` address with a redirect. The error then names the domain: use it as the host.

### Limits

- An answer has the type `JsonObject`. A type for each answer is a later step.
- An API key never deletes data. The client has methods for GET, POST, PUT, and PATCH only.
- All of a person's keys share 100 requests an hour on Hobby, and 300 on other plans.
- A Read and write key makes at most 30 changes an hour. All API keys of the instance together make at most 100 changes an hour. A change is a POST, PUT, or PATCH request. Above the limit, the instance answers 429 `too_many_requests`.
- The client checks the key, the address, and the path parameters. The instance checks the query and the body, and answers 400 when a value is wrong.

## Node.js versions

Node.js 22 and later. Each version is tested on Node.js 22, 24, and 26.

## License

[MIT](LICENSE)
