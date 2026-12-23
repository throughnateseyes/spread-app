// Offline checks for turning a listing into the words on a post (src/facts.ts).
//   node scripts/test-facts.mjs
import assert from 'node:assert/strict';
import { captionProblems, factEdits, factsTable, plainFeature, sameListing } from '../src/facts.ts';

let passed = 0;
const check = (name, fn) => {
  fn();
  passed++;
  console.log(`ok  ${name}`);
};
let n = 0;
const text = (t) => ({ type: 'text', id: `t${++n}`, text: t });
const frame = (...children) => ({ type: 'frame', id: `f${++n}`, name: 'Frame', children });
const listing = (o = {}) => ({
  url: 'https://example.com/listing/12-oak-street-unit-1/',
  address: '12 Oak Street',
  unit: '1',
  price: 6300,
  beds: 2,
  baths: 2,
  sqft: 900,
  neighborhood: 'Buena Vista',
  unitFeatures: ['Dishwasher', 'In-Unit Washer/Dryer', 'Patio', 'Walk In Closet'],
  buildingFeatures: ['Courtyard', 'Gated Entry', 'Online Payment Portal', 'Pet Friendly', 'Resident Support Service', 'Common Area Laundry', 'Shared Common Backyard', 'Common Area Lounge', 'Storage', 'Garden Space', 'BBQ Area'],
  ...o,
});
const post = () => [
  frame(text('Nob Hill'), text('One bedroom at 645 Main Street')),
  frame(
    text('645 Main Street Unit 404'),
    text('One Bedroom,\nOne Bath'),
    frame(text('Rent'), text('$5,500/month')),
    frame(text('Size'), text('574 sq ft')),
    frame(text('In the unit'), text('Washer/dryer, dishwasher, patio')),
    frame(text('Building'), text('Elevator, lounge, storage')),
    frame(text('Pets'), text('Pet friendly')),
  ),
  frame(text('Live in\nNob Hill'), text('Link in bio for details')),
];
const edited = (plan) => Object.fromEntries(plan.edits.map((e) => [e.from, e.to]));

check('the facts table, in house words', () => {
  assert.deepEqual(factsTable(listing()), {
    title: 'Two Bedroom, Two Bath',
    address: '12 Oak Street Unit 1',
    rent: '$6,300/month',
    size: '900 sq ft',
    unit: 'Washer/dryer, dishwasher, patio',
    building: 'Courtyard, garden, BBQ area',
    pets: 'Pet friendly',
  });
  assert.equal(plainFeature('Common Area Laundry'), 'Laundry');
  assert.equal(plainFeature('Rooftop Space'), 'Rooftop');
  assert.equal(factsTable(listing({ beds: 0, baths: 1 })).title, 'Studio, One Bath');
  assert.equal(factsTable(listing({ baths: 2.5 })).title, 'Two Bedroom, 2.5 Bath');
  assert.equal(factsTable(listing({ unitFeatures: [], price: null })).unit, null);
});

check('laundry counts only when the unit has no washer', () => {
  const b = { buildingFeatures: ['Common Area Laundry', 'Elevator'] };
  assert.equal(factsTable(listing(b)).building, 'Elevator');
  assert.equal(factsTable(listing({ ...b, unitFeatures: ['Dishwasher'] })).building, 'Elevator, laundry');
});

check('the last post becomes the next one', () => {
  const plan = factEdits(post(), listing());
  assert.equal(plan.same, false);
  assert.deepEqual(edited(plan), {
    'One bedroom at 645 Main Street': 'Two bedrooms at 12 Oak Street',
    '645 Main Street Unit 404': '12 Oak Street Unit 1',
    'One Bedroom,\nOne Bath': 'Two Bedroom,\nTwo Bath',
    '$5,500/month': '$6,300/month',
    '574 sq ft': '900 sq ft',
    'Elevator, lounge, storage': 'Courtyard, garden, BBQ area',
    'Nob Hill': 'Buena Vista',
    'Live in\nNob Hill': 'Live in\nBuena Vista',
  });
  assert.deepEqual(plan.check, []);
});

check('a neighborhood set on two lines stays on two', () => {
  const nodes = [text('Buena\nVista'), text('Live in\nBuena Vista')];
  assert.deepEqual(edited(factEdits(nodes, listing({ neighborhood: 'Nob Hill' }))), { 'Buena\nVista': 'Nob\nHill', 'Live in\nBuena Vista': 'Live in\nNob Hill' });
  assert.equal(edited(factEdits(nodes, listing({ neighborhood: 'Marina' })))['Buena\nVista'], 'Marina');
});

check('a city, or a word after "in", is not a neighborhood', () => {
  const nodes = [text('Homes in San Francisco'), text('San Francisco'), text('Washer in Unit')];
  assert.deepEqual(factEdits(nodes, listing({ city: 'San Francisco' })).edits, []);
});

check('with the old listing saved, the neighborhood follows too', () => {
  const saved = { ...listing({ address: '645 Main Street', unit: '404', price: 5500, neighborhood: 'Nob Hill' }), readAt: 1 };
  const plan = factEdits(post(), listing(), saved);
  assert.equal(edited(plan)['Nob Hill'], 'Buena Vista');
  assert.equal(edited(plan)['Live in\nNob Hill'], 'Live in\nBuena Vista');
});

check('the same listing: only the rent and size, never the wording', () => {
  const f = listing({ address: '645 Main Street', unit: '404', price: 5200, beds: 1, baths: 1, sqft: 574, neighborhood: 'Nob Hill' });
  assert.equal(sameListing(post(), undefined, f), true);
  const plan = factEdits(post(), f);
  assert.deepEqual(edited(plan), { '$5,500/month': '$5,200/month' });
  assert.deepEqual(plan.check, []);
});

check('another unit in the same building is another listing', () => {
  assert.equal(sameListing(post(), undefined, listing({ address: '645 Main Street', unit: '405' })), false);
});

check('a rent on the cover follows; another amount does not', () => {
  const nodes = [text('$2,600'), text('/month'), text('$500 off'), frame(text('Rent'), text('$2,600/month'))];
  assert.deepEqual(edited(factEdits(nodes, listing())), { '$2,600': '$6,300', '$2,600/month': '$6,300/month' });
});

check('off the market: the rent stays and is reported', () => {
  const plan = factEdits(post(), listing({ price: null }));
  assert.ok(!('$5,500/month' in edited(plan)));
  assert.deepEqual(plan.missing, ['Rent']);
});

check('a line that is wrong for a studio is still listed', () => {
  const plan = factEdits(post(), listing({ beds: 0, baths: 1 }));
  assert.deepEqual(plan.check.map((c) => c.text), ['One bedroom at 12 Oak Street']);
});

check('a hook is left to be written', () => {
  const plan = factEdits([text('A studio in\nthe Mission 👀'), text('Three bedrooms and plenty of sunlight')], listing({ beds: 0 }));
  assert.deepEqual(plan.edits, []);
  assert.equal(plan.check.length, 2);
});

check('a roundup of several apartments is left alone', () => {
  const plan = factEdits([text('12 Pine Street Unit 3'), text('$3,000'), text('90 Elm Street Unit 8'), text('$4,000')], listing());
  assert.deepEqual(plan.edits, []);
  assert.deepEqual(plan.several, ['12 Pine Street Unit 3', '90 Elm Street Unit 8']);
});

check('the sender’s address in an email footer stays', () => {
  const nodes = [...post(), { ...frame(text('Our office, 200 Bush Street')), name: 'Section / Footer' }];
  assert.ok(!Object.keys(edited(factEdits(nodes, listing()))).some((k) => /Bush/.test(k)));
});

check('captions', () => {
  const facts = { address: '12 Oak Street', price: 6300 };
  assert.deepEqual(captionProblems('📍 12 Oak Street, Unit 1 | Buena Vista\n\nTwo bedrooms.', facts), []);
  assert.match(captionProblems('12 Oak Street #306', facts)[0], /Unit 306/);
  assert.match(captionProblems('📍 645 Main Street, Unit 404', facts)[0], /645 Main Street/);
  assert.match(captionProblems('$5,500 a month', facts)[0], /\$6,300/);
  assert.equal(captionProblems('x'.repeat(2201)).length, 1);
  assert.equal(captionProblems('See [Neighborhood] soon').length, 1);
});

console.log(`\n${passed} checks passed`);
