// Turns the user's device coordinates into a city name without sending them to any outside
// service: nearest major Indian city from a small built-in table. Good enough for picking the
// city on ticket and pharmacy sites; anything far from these cities needs the user to name one.

const CITIES: [name: string, lat: number, lon: number][] = [
  ["Delhi", 28.6139, 77.209], ["Noida", 28.5355, 77.391], ["Gurugram", 28.4595, 77.0266], ["Faridabad", 28.4089, 77.3178],
  ["Ghaziabad", 28.6692, 77.4538], ["Mumbai", 19.076, 72.8777], ["Thane", 19.2183, 72.9781], ["Navi Mumbai", 19.033, 73.0297],
  ["Pune", 18.5204, 73.8567], ["Bengaluru", 12.9716, 77.5946], ["Chennai", 13.0827, 80.2707], ["Hyderabad", 17.385, 78.4867],
  ["Kolkata", 22.5726, 88.3639], ["Ahmedabad", 23.0225, 72.5714], ["Surat", 21.1702, 72.8311], ["Vadodara", 22.3072, 73.1812],
  ["Jaipur", 26.9124, 75.7873], ["Lucknow", 26.8467, 80.9462], ["Kanpur", 26.4499, 80.3319], ["Chandigarh", 30.7333, 76.7794],
  ["Mohali", 30.7046, 76.7179], ["Ludhiana", 30.901, 75.8573], ["Amritsar", 31.634, 74.8723], ["Dehradun", 30.3165, 78.0322],
  ["Indore", 22.7196, 75.8577], ["Bhopal", 23.2599, 77.4126], ["Nagpur", 21.1458, 79.0882], ["Nashik", 19.9975, 73.7898],
  ["Goa", 15.4909, 73.8278], ["Kochi", 9.9312, 76.2673], ["Thiruvananthapuram", 8.5241, 76.9366], ["Coimbatore", 11.0168, 76.9558],
  ["Mysuru", 12.2958, 76.6394], ["Mangaluru", 12.9141, 74.856], ["Visakhapatnam", 17.6868, 83.2185], ["Vijayawada", 16.5062, 80.648],
  ["Bhubaneswar", 20.2961, 85.8245], ["Patna", 25.5941, 85.1376], ["Ranchi", 23.3441, 85.3096], ["Guwahati", 26.1445, 91.7362],
  ["Varanasi", 25.3176, 82.9739], ["Agra", 27.1767, 78.0081], ["Raipur", 21.2514, 81.6296], ["Jodhpur", 26.2389, 73.0243],
  ["Udaipur", 24.5854, 73.7125], ["Madurai", 9.9252, 78.1198], ["Srinagar", 34.0837, 74.7973], ["Jammu", 32.7266, 74.857],
];

const MAX_KM = 40;

function km(aLat: number, aLon: number, bLat: number, bLon: number) {
  const r = (d: number) => (d * Math.PI) / 180;
  const h = Math.sin(r(bLat - aLat) / 2) ** 2 + Math.cos(r(aLat)) * Math.cos(r(bLat)) * Math.sin(r(bLon - aLon) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

/** The nearest listed city within 40 km, or null. */
export function cityFor(latitude: number, longitude: number): string | null {
  let best: { name: string; d: number } | null = null;
  for (const [name, lat, lon] of CITIES) {
    const d = km(latitude, longitude, lat, lon);
    if (!best || d < best.d) best = { name, d };
  }
  return best && best.d <= MAX_KM ? best.name : null;
}
