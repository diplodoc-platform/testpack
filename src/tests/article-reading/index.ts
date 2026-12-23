import {test} from '@playwright/test';

import {registerArticleReadingScenario} from './scenario';

registerArticleReadingScenario((title, scenario) => {
    test(title, async ({page}) => {
        const body = page.locator('.dc-doc-page__body, [data-article-content]');

        await scenario({
            async openDocument(path) {
                await page.goto(`/ru/${path}`);
            },
            primaryHeading: () => page.getByRole('heading', {level: 1}),
            text: (content) => body.getByText(content, {exact: true}),
        });
    });
});
