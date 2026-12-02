# ts-ocpp

:zap: OCPP (Open Charge Point Protocol) implemented in Typescript. Supports OCPP-JSON v1.6 and OCPP-SOAP v1.5.

## install

```bash
yarn add @plugoinc/ts-ocpp
# OR
npm install @plugoinc/ts-ocpp --save
```

## instruction

### central system

defining a central system that accepts OCPP requests:

```typescript
// port and request handler as arguments
const centralSystem = new CentralSystem(3000, (req, { chargePointId }) => {
  switch (req.action) {
    case 'Heartbeat':
      // returns a successful response
      // (we pass the action and ocpp version so typescript knows which fields are needed)
      return {
        action: req.action,
        ocppVersion: req.ocppVersion,
        currentTime: new Date().toISOString()
      };
  }
  throw new Error('message not supported');
});
```

sending a request to the chargepoint "123":

```typescript
// Returns a Either(Error or Success) object(functional, will not throw on error)
const response = await centralSystem.sendRequest({ chargePointId: '123', ocppVersion: 'v1.6-json', action: 'GetConfiguration', payload: {} });
// it can be used in a functional way
response.map(({ configurationKey }) => configurationKey[0].key);
// or can be used in the standard JS way(will throw if there was an error)
const unsafeResponse = response.unsafeCoerce();
```

choosing the message id and the response timeout of a single request(OCPP 1.6 JSON only):

```typescript
import { OCPPRequestTimedOutError } from '@plugoinc/ts-ocpp';

const messageId = '6f1c2a3e-0000-4000-8000-000000000000';
for (let attempt = 1; attempt <= 3; attempt++) {
  const response = await centralSystem.sendRequest({
    chargePointId: '123',
    ocppVersion: 'v1.6-json',
    action: 'RemoteStartTransaction',
    payload: { idTag: 'TAG' },
    // when omitted, a new UUID is generated
    messageId,
    // in milliseconds. When omitted, `websocketRequestTimeout` is used
    requestTimeout: 10_000,
  });
  // after a timeout the id is no longer waited for, so the same id can be sent again
  // (allowed by OCPP-J 1.6 errata, section 3.1)
  if (response.isLeft() && response.extract() instanceof OCPPRequestTimedOutError) continue;
  break;
}
```

### chargepoint

defining a chargepoint that accepts OCPP requests:

```typescript
// port, request handler and central system URL as arguments
const chargepoint = new ChargePoint(3001, req => {
  switch (action) {
    case 'GetConfiguration':
      // returns a successful response
      // (we pass the action and ocpp version so typescript knows which fields are needed)
      return {
        action: req.action,
        ocppVersion: req.ocppVersion,
        configurationKey: [],
      };
  }
  throw new Error('message not supported');
});
```

sending a request to the central system(see central system's section to understand the return type):
```typescript
const response = await chargepoint.sendRequest({ action: 'Heartbeat', ocppVersion: '1.6-json', payload: {} );
```

### troubleshooting

Set the environment variable `DEBUG` to `ts-ocpp:*` to enable troubleshooting.
