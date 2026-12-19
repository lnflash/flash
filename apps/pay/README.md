# Flash Pay

## What is it for?

This app is a web application that can be used to send tips or payments to users.

It serves two things in production:

- the web pay page and printable pay code at `pay.<domain>/<username>`
- the lightning address endpoint at `<domain>/.well-known/lnurlp/<username>`,
  where every payment to `<username>@<domain>` starts

The mobile app's receive pay code and Flash POS both link to these addresses.

## Where it lives and how it ships

This app used to be its own repository, lnflash/flash-pay (a fork of
GaloyMoney/galoy-pay). It was moved here at flash-pay commit `00dfc44`; the
older history stays in that repository.

It is a separate package from the backend: its own `package.json`,
`yarn.lock`, Node version (20) and Docker image. Run every command below from
`apps/pay`.

`.github/workflows/pay.yml` checks the code on pull requests that touch
`apps/pay`, and on `main` builds the image `lnflash/flash-pay`. The `flash-pay`
chart in lnflash/charts pins that image by digest, and lnflash/deployments pins
the chart version.

It uses query, mutation and subscription operations from the public GraphQL
API in this repository (`src/graphql/public/schema.graphql`). `yarn codegen`
reads that file directly.

## How to run this repo locally?

In the project directory, create a file name `.env.local` and fill it with

```
NEXT_PUBLIC_GRAPHQL_HOSTNAME='api.staging.galoy.io'
NEXT_PUBLIC_GRAPHQL_HOSTNAME_INTERNAL='api.staging.galoy.io'
NEXT_PUBLIC_GRAPHQL_URI_INTERNAL='api.staging.galoy.io'
NEXT_PUBLIC_GRAPHQL_WEBSOCKET_URL='wss://ws.staging.galoy.io/graphql'
```

(or use your custom API URL), then run

```sh
yarn install
yarn dev
```

This will run the app in the development mode.

Open [http://localhost:3000](http://localhost:3000) to view it in the browser.

The page will automatically reload when you make edits.

You will also see any lint errors in the console.

## How to run this repo in docker?

In your terminal, run

```sh
yarn build:docker
```

then run

```sh
yarn dev:docker
```

This will spin up an instance of a galoy-pay docker container running on <http://localhost:3000>

This will also run the app in production mode.

## How to build for production?

In the project directory, you can run:

```sh
yarn install
yarn build
```

This will build the app for production under a `build` folder. It will bundle React in production mode and optimize the build for the best performance. The build will be minified, and the bundled files will include unique hashes in their names.

See the section about [deployment](https://facebook.github.io/create-react-app/docs/deployment) for more information.
