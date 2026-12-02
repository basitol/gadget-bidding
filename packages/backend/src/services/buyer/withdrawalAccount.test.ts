import { personalNameMatches } from './withdrawalAccount.service';

describe('withdrawal account: is it in their name?', () => {
  it('matches two of their name words in any order, ignoring case and extra names', () => {
    expect(personalNameMatches('QUADRI ABDULBASIT OLAITAN', 'Abdulbasit Quadri')).toBe(true);
    expect(personalNameMatches('Ngozi Eze', 'ngozi  eze')).toBe(true);
    expect(personalNameMatches('ADA-OBI NNEKA', 'Nneka Ada-Obi')).toBe(true);
  });

  it('refuses someone else’s account', () => {
    expect(personalNameMatches('TEST ACCOUNT 0123456789', 'Abdulbasit Quadri')).toBe(false);
    expect(personalNameMatches('QUADRI BUSAYO', 'Abdulbasit Quadri')).toBe(false);
  });

  it('needs the one word when their name has only one', () => {
    expect(personalNameMatches('TOBI ADEWALE', 'Tobi')).toBe(true);
    expect(personalNameMatches('ANY NAME', '')).toBe(false);
  });
});
