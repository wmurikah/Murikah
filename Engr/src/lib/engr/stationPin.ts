export interface StationPin {
  latitude: number | null;
  longitude: number | null;
}

export function stationMapUrl({ latitude, longitude }: StationPin): string | null {
  if (
    latitude == null ||
    longitude == null ||
    !Number.isFinite(latitude) ||
    !Number.isFinite(longitude) ||
    Math.abs(latitude) > 90 ||
    Math.abs(longitude) > 180
  )
    return null;
  return 'https://www.google.com/maps/search/?api=1&query=' + latitude + ',' + longitude;
}
