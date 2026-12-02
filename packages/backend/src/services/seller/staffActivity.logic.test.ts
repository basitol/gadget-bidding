import { describeStaffAction, succeeded } from './staffActivity.logic';

const A = '0b7a4f7e-1c2d-4e5f-8a9b-0c1d2e3f4a5b';

describe('describeStaffAction', () => {
  it.each([
    ['POST', `/api/v1/seller/manage/${A}/end`, 'Ended a listing', 'auction'],
    ['POST', `/api/v1/seller/manage/${A}/end-early`, 'Ended a listing early', 'auction'],
    ['PATCH', `/api/v1/seller/manage/${A}`, 'Changed a listing’s price or length', 'auction'],
    ['POST', `/api/v1/seller/manage/${A}/relist`, 'Relisted an item', 'auction'],
    ['PUT', `/api/v1/gadgets/${A}`, 'Edited a listing', 'gadget'],
    ['POST', `/api/v1/seller/hub/orders/${A}/dropoff`, 'Chose to drop an order at the hub', 'order'],
    ['POST', `/api/v1/seller/hub/orders/${A}/failed-choice`, 'Chose what happens to an item that failed the hub check', 'order'],
    ['PUT', `/api/v1/orders/${A}/fulfillment`, 'Updated an order', 'order'],
    ['POST', `/api/v1/cases/${A}/seller-reply`, 'Gave the store’s side of a case', 'case'],
    ['DELETE', `/api/v1/cases/${A}/seller-files`, 'Removed a file from a case', 'case'],
  ])('%s %s → "%s" about its %s', (method, path, what, kind) => {
    expect(describeStaffAction(method, path)).toEqual({ what, ref: { kind, id: A } });
  });

  it('things with no item to point at', () => {
    expect(describeStaffAction('POST', '/api/v1/gadgets')).toEqual({ what: 'Sent a new listing for review', ref: null });
    expect(describeStaffAction('PUT', '/api/v1/seller/store/details')).toEqual({ what: 'Changed the store details', ref: null });
    expect(describeStaffAction('PUT', `/api/v1/seller/store/reviews/${A}/reply`)).toEqual({ what: 'Replied to a review', ref: null });
  });

  it('ignores a query string and a trailing slash', () => {
    expect(describeStaffAction('post', `/api/v1/seller/manage/${A}/end/?x=1`)?.what).toBe('Ended a listing');
  });

  it('leaves out reads, steps of something bigger and housekeeping', () => {
    expect(describeStaffAction('GET', `/api/v1/seller/manage/${A}`)).toBeNull();
    expect(describeStaffAction('POST', '/api/v1/gadgets/upload-images')).toBeNull();
    expect(describeStaffAction('POST', '/api/v1/gadgets/device-check')).toBeNull();
    expect(describeStaffAction('PUT', '/api/v1/notifications/read-all')).toBeNull();
    expect(describeStaffAction('DELETE', `/api/v1/notifications/${A}`)).toBeNull();
  });

  it('anything else staff changed still shows, in general words', () => {
    expect(describeStaffAction('POST', '/api/v1/seller/some-new-thing')).toEqual({ what: 'Made a change for the store', ref: null });
  });

  it('never points at something that isn’t an id', () => {
    expect(describeStaffAction('POST', '/api/v1/seller/manage/not-an-id/end')).toEqual({ what: 'Ended a listing', ref: null });
  });
});

describe('succeeded', () => {
  it('only changes that went through', () => {
    expect(succeeded(200)).toBe(true);
    expect(succeeded('201')).toBe(true);
    expect(succeeded(304)).toBe(true);
    expect(succeeded(400)).toBe(false);
    expect(succeeded(403)).toBe(false);
    expect(succeeded(500)).toBe(false);
    expect(succeeded(undefined)).toBe(false);
  });
});
