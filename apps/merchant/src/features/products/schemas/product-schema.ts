import { parseDollarsToMinor } from '@repo/api-client/money';
import {
  merchantCatalogControllerCreateV1BodyDescriptionMax as DESCRIPTION_MAX,
  merchantCatalogControllerCreateV1BodyImagesItemAltMax as ALT_MAX,
  merchantCatalogControllerCreateV1BodyImagesItemUrlMax as URL_MAX,
  merchantCatalogControllerCreateV1BodyImagesMax as IMAGES_MAX,
  merchantCatalogControllerCreateV1BodyNameMax as NAME_MAX,
  merchantCatalogControllerCreateV1BodyNameMin as NAME_MIN,
  merchantCatalogControllerCreateV1BodyPriceMinorMax as PRICE_MAX,
  merchantCatalogControllerCreateV1BodySkuRegExp as SKU,
} from '@repo/api-client/schemas/merchant-catalog';
import { z } from 'zod';

export { IMAGES_MAX };

// Limits from the generated API contract; English messages for people.
export const productSchema = z.object({
  name: z
    .string()
    .trim()
    .min(NAME_MIN, `Use at least ${NAME_MIN} characters.`)
    .max(NAME_MAX, `Use at most ${NAME_MAX} characters.`),
  sku: z
    .string()
    .trim()
    .transform((value) => value.toUpperCase())
    .pipe(
      z
        .string()
        .regex(
          SKU,
          'Use 1-64 letters, digits, dots, dashes or underscores, starting with a letter or digit.',
        ),
    ),
  categoryId: z.string().min(1, 'Choose a category.'),
  price: z.string().refine((value) => {
    const minor = parseDollarsToMinor(value);
    return minor !== null && minor <= PRICE_MAX;
  }, 'Enter a price such as 12.50.'),
  description: z
    .string()
    .trim()
    .min(1, 'Describe the product.')
    .max(DESCRIPTION_MAX, `Use at most ${DESCRIPTION_MAX} characters.`),
  images: z
    .array(
      z.object({
        url: z
          .string()
          .trim()
          .max(URL_MAX, 'This link is too long.')
          .regex(/^https:\/\/\S+$/, 'Use an https:// image link.'),
        alt: z
          .string()
          .trim()
          .max(ALT_MAX, `Use at most ${ALT_MAX} characters.`),
      }),
    )
    .max(IMAGES_MAX),
});

export type ProductFormInput = z.input<typeof productSchema>;
export type ProductFormValues = z.output<typeof productSchema>;
