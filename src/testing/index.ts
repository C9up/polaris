/**
 * `@c9up/polaris/testing`: the provider that answers from a script.
 * `polaris.fake()` hands one out; build one yourself to declare it as a
 * provider: `providers: { main: () => fake.driver('main') }`.
 */

export {
	type FakeCall,
	type FakeOptions,
	FakeProvider,
	type FakeReply,
} from "./FakeProvider.js";
