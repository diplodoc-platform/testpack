import type {Locator} from '@playwright/test';

import {expect} from '@playwright/test';

interface ArticleReadingHost {
    openDocument(path: string): Promise<void>;
    primaryHeading(): Locator;
    text(content: string): Locator;
}

type RegisterScenario = (
    title: string,
    scenario: (host: ArticleReadingHost) => Promise<void>,
) => void;

export function registerArticleReadingScenario(register: RegisterScenario) {
    register('[PAGE-ARTICLE-001] Opens a nested Markdown article', async (host) => {
        await host.openDocument('article-reading/beacon');

        const heading = host.primaryHeading();
        await expect(heading).toBeVisible();
        await expect(heading).toHaveText('Calibrating a field beacon');
        await expect(
            host.text('Align the marker with the north notch before recording the signal.'),
        ).toBeVisible();
    });
}
