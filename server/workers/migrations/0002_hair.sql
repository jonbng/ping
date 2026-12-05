-- Blob haircuts (the haircut feature's two avatar columns), added to D1 after 0001 was already
-- applied. NOT NULL DEFAULT backfills every existing row in the same step — old users keep the
-- bald look, exactly as the Bun shell's addHairColumns does.
ALTER TABLE users ADD COLUMN hair TEXT NOT NULL DEFAULT 'bald';
ALTER TABLE users ADD COLUMN hair_color TEXT NOT NULL DEFAULT '#5c3a26';
