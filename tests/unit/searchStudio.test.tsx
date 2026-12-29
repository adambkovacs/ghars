import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SearchStudio } from "@/components/search/search-studio";
import type { RepoCatalog, UserRepoState } from "@/lib/domain/types";

vi.mock("@/app/repo/[owner]/[name]/actions", () => ({ changeRepoStateAction: vi.fn() }));

const TOTAL = 50;
const repositories = Array.from({ length: TOTAL }, (_, i) => ({
  id: `o/repo${i}`, fullName: `o/repo${i}`, owner: "o", name: `repo${i}`,
  description: "", topics: [], language: "Go", stargazerCount: i, archived: false,
})) as unknown as RepoCatalog[];
const userStates = repositories.map((repo, i) => ({
  userId: "u", repoId: repo.id, state: "saved", tags: [], starredAt: new Date(2026, 0, 1, 0, TOTAL - i),
})) as unknown as UserRepoState[];

const studio = () => (
  <SearchStudio repositories={repositories} userStates={userStates} notes={[]} savedViews={[]} quickQueries={[]} />
);
const cards = () => document.querySelectorAll("article").length;
const type = (value: string) => fireEvent.change(screen.getByPlaceholderText(/search notes/i), { target: { value } });
// text queries: role queries take seconds over this many cards on a loaded machine
const showMore = () => screen.queryByText("Show more", { selector: "button" });
const link = (name: string) => screen.getByText(name, { selector: "a" });

// each card render formats its star count exactly once
let cardRenders: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  cardRenders = vi.spyOn(Number.prototype, "toLocaleString");
});
afterEach(() => {
  cleanup();
  cardRenders.mockRestore();
  vi.unstubAllGlobals();
});

// generous timeout: assertions are counts, jsdom is just slow on a loaded machine
describe("SearchStudio result window", { timeout: 30_000 }, () => {
  // jsdom has no IntersectionObserver, so these also cover browsers without it
  it("renders one batch in server HTML, on load and per keystroke, and shows the full total", () => {
    expect(renderToString(studio()).match(/<article/g)).toHaveLength(20);

    render(studio());
    expect(cards()).toBe(20);
    expect(screen.getByText("50 results")).toBeInTheDocument();

    fireEvent.click(showMore()!);
    expect(cards()).toBe(40);

    cardRenders.mockClear();
    type("repo");
    expect(cardRenders.mock.calls.length).toBeLessThanOrEqual(20);
    expect(cards()).toBe(20);
    expect(screen.getByText("50 results")).toBeInTheDocument();
  });

  it("reaches every result with the button and moves focus to the first revealed card", () => {
    render(studio());

    fireEvent.click(showMore()!);
    expect(document.activeElement).toBe(link("o/repo20"));

    while (showMore()) fireEvent.click(showMore()!);
    expect(cards()).toBe(TOTAL);
    expect(link("o/repo49")).toBeInTheDocument();
  });

  it("reveals on scroll, but not from under a focused button", () => {
    let scrollIntoRange = () => {};
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
          scrollIntoRange = () => callback([{ isIntersecting: true }]);
        }
        observe() {}
        disconnect() {}
      }
    );
    render(studio());

    act(() => scrollIntoRange());
    expect(cards()).toBe(40);

    showMore()!.focus();
    act(() => scrollIntoRange());
    expect(cards()).toBe(40);
  });

  it("keeps revealed cards on Back, but starts over on a fresh visit", () => {
    window.history.pushState(null, "", "/search");
    const first = render(studio());
    fireEvent.click(showMore()!);
    const revealed = cards();
    first.unmount();

    window.dispatchEvent(new PopStateEvent("popstate"));
    const back = render(studio());
    expect(cards()).toBe(revealed);
    back.unmount();

    render(studio());
    expect(cards()).toBe(20);
  });
});
