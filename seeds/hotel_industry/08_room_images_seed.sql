-- Room images. Each room is looked up by hotel name and room number (unique
-- per hotel), with no LIMIT: a duplicate hotel name fails the seed loudly
-- instead of attaching images to an arbitrary room. Idempotent per
-- (room, image URL), so re-running the seeds adds no duplicates.
INSERT INTO hotel_industry.room_images (room_id, image_url, uploaded_at)
SELECT rooms.id, seed.image_url, seed.uploaded_at::timestamptz
FROM (
    VALUES
        ('Grand Hotel', '101', 'https://images.unsplash.com/photo-1631049307264-da0ec9d70304?w=800', '2024-07-15 10:30:00+00'),
        ('Grand Hotel', '101', 'https://images.unsplash.com/photo-1596394516093-501ba68a0ba6?w=800', '2024-07-15 10:35:00+00'),
        ('Grand Hotel', '101', 'https://images.unsplash.com/photo-1564501049412-61c2a3083791?w=800', '2024-07-15 10:40:00+00'),
        ('Grand Hotel', '102', 'https://images.unsplash.com/photo-1611892440504-42a792e24d32?w=800', '2024-07-16 14:20:00+00'),
        ('Grand Hotel', '102', 'https://images.unsplash.com/photo-1590490360182-c33d57733427?w=800', '2024-07-16 14:25:00+00'),
        ('Cozy Inn',    '201', 'https://images.unsplash.com/photo-1568495248636-6432b97bd949?w=800', '2024-07-18 09:15:00+00'),
        ('Cozy Inn',    '201', 'https://images.unsplash.com/photo-1584132967334-10e028bd69f7?w=800', '2024-07-18 09:20:00+00'),
        ('Cozy Inn',    '201', 'https://images.unsplash.com/photo-1571003123894-1f0594d2b5d9?w=800', '2024-07-18 09:25:00+00')
) AS seed(hotel_name, room_number, image_url, uploaded_at)
JOIN hotel_industry.rooms rooms
  ON rooms.room_number = seed.room_number
 AND rooms.hotel_id = (SELECT id FROM hotel_industry.hotels WHERE name = seed.hotel_name)
WHERE NOT EXISTS (
    SELECT 1 FROM hotel_industry.room_images existing
    WHERE existing.room_id = rooms.id AND existing.image_url = seed.image_url
);
